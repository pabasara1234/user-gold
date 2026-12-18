import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type UTCTimestamp,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  TickMarkType,
} from 'lightweight-charts'
import { get, onValue, ref, remove, set } from 'firebase/database'
import { Activity, ArrowDownRight, ArrowUpRight, Bell, BookOpen, ChartNoAxesCombined, Check, CircleAlert, Copy, CreditCard, House, Info, LogOut, LockKeyhole, MessageCircle, RefreshCw, Settings, ShieldCheck, Star, UserRound, X } from 'lucide-react'
import { AuthProvider } from './auth'
import { useAuth, type UserProfile } from './auth-context'
import { isAdminMessage, type AdminMessage } from './admin-messages'
import { firebaseReady, profilesDb, signalSymbolKey } from './firebase'
import { apiUrl, appPath } from './deployment'

type Signal = {
  direction: 'buy' | 'sell'
  entry_time: number
  entry: number
  stop: number
  target?: number
  outcome?: 'stop' | 'target' | 'open'
  result_r?: number
  session_name?: string | null
  setup?: string
  signal_strength?: string
  key_source?: string
  symbol?: string
  source?: string
}
type ManualTrade = Signal & { id: string; target: number; source: 'manual' }
type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number }
type SessionSummary = { target_r: number; session: string; summary: { wins: number; losses: number; trades: number; win_rate: number } }
const memberNavItems = [
  { id: 'home', label: 'Home', icon: House },
  { id: 'analysis', label: 'Analysis', icon: ChartNoAxesCombined },
  { id: 'messages', label: 'Messages', icon: MessageCircle },
  { id: 'guide', label: 'Guide', icon: BookOpen },
  { id: 'plans', label: 'Plans', icon: CreditCard },
  { id: 'about', label: 'About', icon: Info },
  { id: 'settings', label: 'Settings', icon: Settings },
] as const
type MemberPage = typeof memberNavItems[number]['id']
const USDT_TRON_DEPOSIT_ADDRESS = 'TDBdUcB6hU86Dpdv6RoqWQXSrkLsa83ETY'

function getMemberPage(): MemberPage {
  const page = new URLSearchParams(window.location.search).get('page')
  return memberNavItems.find((item) => item.id === page)?.id ?? 'home'
}

function memberPageHref(page: MemberPage) {
  return page === 'home' ? appPath() : `${appPath()}?page=${page}`
}

const memberPageTitles: Record<MemberPage, { title: string; description: string }> = {
  home: { title: 'Market overview', description: 'Your live chart and confirmed signals.' },
  analysis: { title: 'Trade analysis', description: 'Review strategy levels and historical session performance.' },
  messages: { title: 'Messages', description: 'Read announcements from the administrator.' },
  guide: { title: 'Signal guide', description: 'Learn how to read the signal desk.' },
  plans: { title: 'Membership plans', description: 'Review available member access plans.' },
  about: { title: 'About NextGen Gold', description: 'Learn about the app and the team behind it.' },
  settings: { title: 'Account settings', description: 'Manage your profile and password.' },
}

function findSignalCandle(candles: Candle[], entryTime: number) {
  let closest: Candle | undefined
  for (const candle of candles) {
    if (candle.time === entryTime) return candle
    if (!closest || Math.abs(candle.time - entryTime) < Math.abs(closest.time - entryTime)) {
      closest = candle
    }
    if (candle.time > entryTime + 5 * 60) break
  }
  return closest && Math.abs(closest.time - entryTime) <= 5 * 60 ? closest : undefined
}

function chartDate(time: Time) {
  if (typeof time === 'number') return new Date(time * 1000)
  if (typeof time === 'string') return new Date(time)
  return new Date(Date.UTC(time.year, time.month - 1, time.day))
}

function formatColomboTime(time: Time) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(chartDate(time))
}

function formatColomboTick(time: Time, tickMarkType: TickMarkType) {
  const date = chartDate(time)
  if (tickMarkType === TickMarkType.Year) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', year: 'numeric' }).format(date)
  }
  if (tickMarkType === TickMarkType.Month) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', month: 'short' }).format(date)
  }
  if (tickMarkType === TickMarkType.DayOfMonth) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: 'short' }).format(date)
  }
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Colombo',
    hour: '2-digit',
    minute: '2-digit',
    ...(tickMarkType === TickMarkType.TimeWithSeconds ? { second: '2-digit' } : {}),
    hourCycle: 'h23',
  }).format(date)
}

function Portal() {
  const authState = useAuth()
  if (!firebaseReady) return <SetupNotice />
  if (authState.loading) return <div className="portal-loading"><span className="loader-mark" />Checking access</div>
  if (!authState.user) return <AccessForm />
  if (authState.isAdmin) {
    const adminProfile = authState.profile ?? {
      uid: authState.user.uid,
      fullName: authState.user.displayName || authState.user.email || 'Administrator',
      email: authState.user.email || '',
      phone: '',
      nic: '',
      status: 'approved' as const,
    }
    return <SignalDesk profile={adminProfile} />
  }
  if (!authState.profile) return <PendingAccess title="Account details unavailable" detail="Your profile could not be found. Contact the administrator before retrying." />
  if (authState.profile.status === 'pending') return <PendingAccess title="Access request received" detail="Your account is waiting for admin approval. The signal desk will unlock as soon as access is granted." />
  if (authState.profile.status !== 'approved') return <PendingAccess title="Access is not active" detail="This account does not currently have signal desk access. Contact the administrator for help." />
  if (
    typeof authState.profile.subscriptionExpiresAt === 'number'
    && authState.profile.subscriptionExpiresAt <= Date.now()
  ) return <PendingAccess title="Subscription ended" detail="Your subscription period has ended. Contact the administrator to renew access." />
  return <SignalDesk profile={authState.profile} />
}

export default function UserPortal() {
  return <AuthProvider><Portal /></AuthProvider>
}

function SetupNotice() {
  return <main className="setup-screen"><div className="setup-panel"><Brand /><span className="eyebrow">ONE-TIME SETUP</span><h1>Firebase is not connected yet.</h1><p>Add the Firebase web app values and both Realtime Database URLs to a local <code>.env</code> file, then restart Vite.</p></div></main>
}

function AccessForm() {
  const { login, register, resetPassword, error, clearError } = useAuth()
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [busy, setBusy] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [loginEmail, setLoginEmail] = useState('')
  const [registerEmail, setRegisterEmail] = useState('')
  const [formError, setFormError] = useState('')
  const [formNotice, setFormNotice] = useState('')
  const [resetMessage, setResetMessage] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>, submittedMode: 'login' | 'register') {
    event.preventDefault()
    setMode(submittedMode)
    setBusy(true)
    setFormError('')
    setFormNotice('')
    setResetMessage('')
    clearError()
    const data = new FormData(event.currentTarget)
    try {
      const email = String(data.get('email') ?? '').trim()
      const password = String(data.get('password') ?? '')
      if (submittedMode === 'login') await login(email, password)
      else {
        const fullName = String(data.get('fullName') ?? '').trim()
        const phone = String(data.get('phone') ?? '').trim()
        const nic = String(data.get('nic') ?? '').trim()
        if (password.length < 8) throw new Error('Use a password with at least 8 characters.')
        await register({ fullName, email, phone, nic }, password)
        setFormNotice('Your request was created. Sign in after the administrator approves it.')
      }
    } catch (reason) {
      setFormError(firebaseMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  async function sendResetLink() {
    if (!loginEmail.trim()) {
      setFormError('Enter your email address first.')
      return
    }
    setResetBusy(true)
    setFormError('')
    setResetMessage('')
    try {
      await resetPassword(loginEmail)
      setResetMessage('If this email has an account, a password reset link has been sent.')
    } catch {
      setResetMessage('Could not send the reset email. Check your email address and try again.')
    } finally {
      setResetBusy(false)
    }
  }

  function switchMode(nextMode: 'login' | 'register') {
    setMode(nextMode)
    setFormError('')
    setFormNotice('')
    setResetMessage('')
    clearError()
  }

  return <main className="auth-screen member-auth-screen">
    <section className="auth-panels" aria-label="Member access">
      <article className={`auth-form-wrap auth-card login-card ${mode === 'login' ? 'active-card' : ''}`}>
        <div className="auth-card-heading"><span className="eyebrow">MEMBER ACCESS</span><h1>Welcome back</h1><p className="auth-subtitle">Log in to your account.</p></div>
        <form className="auth-form" onSubmit={(event) => void submit(event, 'login')}>
          <label>Email address<input name="email" autoComplete="email" type="email" required maxLength={254} value={loginEmail} onChange={(event) => { setLoginEmail(event.target.value); setResetMessage('') }} /></label>
          <label>Password<input name="password" autoComplete="current-password" type="password" required minLength={8} /></label>
          <button className="forgot-password" type="button" disabled={resetBusy} onClick={() => void sendResetLink()}>{resetBusy ? 'Sending reset link…' : 'Forgot password?'}</button>
          {(mode === 'login' && (formError || error)) && <div className="form-error" role="alert"><CircleAlert size={15} />{formError || error}</div>}
          {resetMessage && <p className="reset-message" role="status">{resetMessage}</p>}
          <button className="primary-button" type="submit" disabled={busy}>{busy && mode === 'login' ? 'Please wait…' : 'Login'}</button>
        </form>
        <div className="auth-switch"><span>Don't have an account?</span><button type="button" onClick={() => switchMode('register')}>Sign up</button></div>
        <p className="privacy-note"><LockKeyhole size={13} /> Passwords are handled by Firebase Authentication.</p>
      </article>
      <article className={`auth-form-wrap auth-card register-card ${mode === 'register' ? 'active-card' : ''}`}>
        <div className="auth-card-heading"><span className="eyebrow">NEW MEMBER</span><h2>Create your account</h2><p className="auth-subtitle">Request access to the signal desk.</p></div>
        <form className="auth-form" onSubmit={(event) => void submit(event, 'register')}>
          <label>Full name<input name="fullName" autoComplete="name" required maxLength={100} /></label>
          <div className="form-two"><label>Phone number<input name="phone" autoComplete="tel" type="tel" required maxLength={24} /></label><label>NIC number<input name="nic" autoComplete="off" required minLength={8} maxLength={15} /></label></div>
          <label>Email address<input name="email" autoComplete="email" type="email" required maxLength={254} value={registerEmail} onChange={(event) => setRegisterEmail(event.target.value)} /></label>
          <label>Password<input name="password" autoComplete="new-password" type="password" required minLength={8} /></label>
          {(mode === 'register' && formError) && <div className="form-error" role="alert"><CircleAlert size={15} />{formError}</div>}
          {formNotice && <p className="reset-message" role="status">{formNotice}</p>}
          <button className="primary-button" type="submit" disabled={busy}>{busy && mode === 'register' ? 'Please wait…' : 'Sign up'}</button>
        </form>
        <div className="auth-switch"><span>Already have an account?</span><button type="button" onClick={() => switchMode('login')}>Log in</button></div>
      </article>
    </section>
    <span className="auth-copyright">NEXTGEN GOLD <b>·</b> SIGNALS ARE FOR INFORMATION ONLY</span>
  </main>
}

function PendingAccess({ title, detail }: { title: string; detail: string }) {
  const { logout } = useAuth()
  return <main className="pending-screen"><div className="pending-panel"><Brand /><span className="pending-icon"><ShieldCheck size={23} /></span><span className="eyebrow">ACCOUNT ACCESS</span><h1>{title}</h1><p>{detail}</p><button className="secondary-button" type="button" onClick={() => void logout()}><LogOut size={15} /> Sign out</button></div></main>
}

function SignalDesk({ profile }: { profile: UserProfile }) {
  const { logout, user, isAdmin } = useAuth()
  const userUid = user?.uid
  const [symbol, setSymbol] = useState('GOLD')
  const [symbolInput, setSymbolInput] = useState('GOLD')
  const [signals, setSignals] = useState<Signal[]>([])
  const [signalFeedError, setSignalFeedError] = useState('')
  const [adminMessages, setAdminMessages] = useState<AdminMessage[]>([])
  const [adminMessagesError, setAdminMessagesError] = useState('')
  const [readMessageMarker, setReadMessageMarker] = useState<{ uid: string; timestamp: number } | null>(null)
  const [messageReadError, setMessageReadError] = useState('')
  const [manualTrades, setManualTrades] = useState<ManualTrade[]>([])
  const [manualTradeError, setManualTradeError] = useState('')
  const [candles, setCandles] = useState<Candle[]>([])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [chartState, setChartState] = useState('Loading market data')
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  const [pushEnabled, setPushEnabled] = useState(false)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushMessage, setPushMessage] = useState('')
  const [paymentCopyStatus, setPaymentCopyStatus] = useState<'idle' | 'copied' | 'unsupported' | 'failed'>('idle')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [signalNotice, setSignalNotice] = useState<Signal | null>(null)
  const chartNode = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null)
  const renderedCandlesRef = useRef<Candle[]>([])
  const chartInitializedRef = useRef(false)
  const seenSignalIdsRef = useRef<{ symbol: string; ids: Set<string> } | null>(null)
  const subscriptionReminderRef = useRef<string | null>(null)
  const readMessageTimestampRef = useRef(0)
  const lastReadAdminMessageAt = readMessageMarker?.uid === userUid
    ? readMessageMarker.timestamp
    : null
  const latestSignals = useMemo(() => [...signals].sort((a, b) => b.entry_time - a.entry_time).slice(0, 3), [signals])
  const subscriptionNotice = useMemo(() => {
    if (typeof profile.subscriptionExpiresAt !== 'number') return ''
    const remainingMs = profile.subscriptionExpiresAt - Date.now()
    const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000))
    if (remainingMs <= 0) return 'Your free trial/subscription has ended.'
    if (remainingDays <= 2) {
      return profile.subscriptionPlan === 'trial7'
        ? `Your 7-day free trial ends ${remainingDays === 1 ? 'tomorrow' : 'today'}.`
        : `Your subscription ends ${remainingDays === 1 ? 'tomorrow' : `in ${remainingDays} days`}.`
    }
    return ''
  }, [profile.subscriptionExpiresAt, profile.subscriptionPlan])

  useEffect(() => {
    if (!profilesDb) return
    return onValue(ref(profilesDb, 'adminMessages'), (snapshot) => {
      const value = snapshot.val() as Record<string, unknown> | null
      const messages = value
        ? Object.entries(value)
          .filter((entry): entry is [string, Omit<AdminMessage, 'id'>] => isAdminMessage(entry[0], entry[1]))
          .map(([id, message]) => ({ id, ...message }))
          .sort((left, right) => right.createdAt - left.createdAt)
        : []
      setAdminMessages(messages)
      setAdminMessagesError('')
    }, (reason) => {
      setAdminMessages([])
      setAdminMessagesError(`Could not read admin messages from Firebase: ${reason.message}`)
    })
  }, [])

  useEffect(() => {
    if (!profilesDb || !userUid) return
    readMessageTimestampRef.current = 0
    return onValue(ref(profilesDb, `adminMessageLastReadAt/${userUid}`), (snapshot) => {
      const value = snapshot.val()
      setReadMessageMarker({
        uid: userUid,
        timestamp: typeof value === 'number' && Number.isFinite(value) ? value : 0,
      })
      setMessageReadError('')
    }, (reason) => {
      setReadMessageMarker(null)
      setMessageReadError(`Could not load message read status: ${reason.message}`)
    })
  }, [userUid])

  useEffect(() => {
    if (!subscriptionNotice || !pushEnabled || Notification.permission !== 'granted') return
    const reminderKey = `${profile.uid}-${profile.subscriptionExpiresAt}-${subscriptionNotice}`
    if (subscriptionReminderRef.current === reminderKey) return
    subscriptionReminderRef.current = reminderKey
    try {
      new Notification(profile.subscriptionPlan === 'trial7' ? 'Free trial ending' : 'Subscription ending', {
        body: subscriptionNotice,
        icon: appPath('nextgen-mark.svg'),
        tag: `subscription-${profile.uid}`,
      })
    } catch {
      // Browser notification is optional; the in-page reminder remains visible.
    }
  }, [profile.subscriptionExpiresAt, profile.subscriptionPlan, profile.uid, pushEnabled, subscriptionNotice])
  const [currentPage, setCurrentPage] = useState(getMemberPage)
  const unreadMessageCount = lastReadAdminMessageAt === null
    ? 0
    : adminMessages.filter((message) => message.createdAt > lastReadAdminMessageAt).length

  useEffect(() => {
    const handlePopState = () => setCurrentPage(getMemberPage())
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  function navigateToPage(page: MemberPage) {
    const href = memberPageHref(page)
    if (`${window.location.pathname}${window.location.search}` !== href) {
      window.history.pushState(null, '', href)
    }
    if (page !== currentPage) setCurrentPage(page)
    setMobileMenuOpen(false)
  }

  function handleMemberPageClick(event: MouseEvent<HTMLAnchorElement>, page: MemberPage) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigateToPage(page)
  }

  useEffect(() => {
    if (
      currentPage !== 'messages'
      || !profilesDb
      || !userUid
      || lastReadAdminMessageAt === null
      || adminMessages.length === 0
    ) return
    const newestMessageAt = Math.max(...adminMessages.map((message) => message.createdAt))
    if (
      newestMessageAt <= lastReadAdminMessageAt
      || newestMessageAt <= readMessageTimestampRef.current
    ) return
    readMessageTimestampRef.current = newestMessageAt
    void set(ref(profilesDb, `adminMessageLastReadAt/${userUid}`), newestMessageAt)
      .then(() => {
        setReadMessageMarker((current) => ({
          uid: userUid,
          timestamp: Math.max(current?.uid === userUid ? current.timestamp : 0, newestMessageAt),
        }))
        setMessageReadError('')
      })
      .catch((reason: unknown) => {
        readMessageTimestampRef.current = lastReadAdminMessageAt
        setMessageReadError(
          `Could not mark messages as read: ${reason instanceof Error ? reason.message : 'Firebase request failed.'}`,
        )
      })
  }, [adminMessages, currentPage, lastReadAdminMessageAt, userUid])

  const renderMemberNav = (className: string) => <nav className={className} aria-label="Member navigation">
    {memberNavItems.map((item) => {
      const Icon = item.icon
      return <a key={item.id} href={memberPageHref(item.id)} onClick={(event) => handleMemberPageClick(event, item.id)} aria-current={currentPage === item.id ? 'page' : undefined} aria-label={item.label}><Icon aria-hidden="true" /><small>{item.label}</small></a>
    })}
  </nav>
  const renderMobileNav = () => <nav className="mobile-member-nav" aria-label="Member navigation">
    <div className="mobile-more-menu" id="mobile-more-menu" hidden={!mobileMenuOpen}>
      <span className="mobile-more-heading">PAGES</span>
      {memberNavItems.filter((item) => item.id !== 'home' && item.id !== 'settings').map((item) => {
        const Icon = item.icon
        return <a key={item.id} href={memberPageHref(item.id)} onClick={(event) => handleMemberPageClick(event, item.id)} aria-current={currentPage === item.id ? 'page' : undefined}><Icon aria-hidden="true" /><span>{item.label}</span></a>
      })}
    </div>
    <button className="mobile-more-trigger" type="button" aria-label="Open additional pages" aria-expanded={mobileMenuOpen} aria-controls="mobile-more-menu" onClick={() => setMobileMenuOpen((open) => !open)}><span><Star aria-hidden="true" /></span></button>
    <a className="mobile-home-link" href={memberPageHref('home')} onClick={(event) => handleMemberPageClick(event, 'home')} aria-label="Home" aria-current={currentPage === 'home' ? 'page' : undefined}><span className="mobile-home-icon"><House aria-hidden="true" /></span></a>
    <a className="mobile-settings-link" href={memberPageHref('settings')} onClick={(event) => handleMemberPageClick(event, 'settings')} aria-label="Account settings" aria-current={currentPage === 'settings' ? 'page' : undefined}><span><UserRound aria-hidden="true" /></span></a>
  </nav>

  useEffect(() => {
    let active = true
    if (!import.meta.env.PROD) return
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return
    void navigator.serviceWorker.ready
      .then((registration) => registration.pushManager.getSubscription())
      .then(async (subscription) => {
        if (!subscription || !user) {
          if (active) setPushEnabled(false)
          return
        }
        if (!profilesDb) throw new Error('Firebase is not configured for browser notifications.')
        const snapshot = await get(ref(profilesDb, `users/${user.uid}/pushSubscriptions`))
        const subscriptions = readPushSubscriptions(snapshot.val())
        const isRegistered = subscriptions.some((item) => item.endpoint === subscription.endpoint)
        if (active) setPushEnabled(Notification.permission === 'granted' && isRegistered)
      })
      .catch((reason: unknown) => {
        if (active) setPushMessage(reason instanceof Error ? reason.message : 'Could not check browser notification settings.')
      })
    return () => { active = false }
  }, [user])

  const updateSignals = useCallback((incomingSignals: unknown[]) => {
    const nextSignals = incomingSignals.filter(isSignal).sort((a, b) => a.entry_time - b.entry_time).slice(-3)
    const ids = new Set(nextSignals.map((signal) => `${signal.entry_time}_${signal.direction}`))
    const previous = seenSignalIdsRef.current
    seenSignalIdsRef.current = { symbol, ids }
    if (previous?.symbol === symbol) {
      const newSignal = nextSignals.slice().reverse().find((signal) => !previous.ids.has(`${signal.entry_time}_${signal.direction}`))
      if (newSignal) {
        setSignalNotice(newSignal)
        const signalId = `${newSignal.entry_time}_${newSignal.direction}`
        window.setTimeout(() => setSignalNotice((current) => (
          current && `${current.entry_time}_${current.direction}` === signalId ? null : current
        )), 10_000)
      }
    }
    setSignals(nextSignals)
  }, [symbol])

  useEffect(() => {
    if (profilesDb) {
      return onValue(ref(profilesDb, `signals/${signalSymbolKey(symbol)}`), (snapshot) => {
        const value = snapshot.val()
        const nextSignals = value && typeof value === 'object' ? Object.values(value) : []
        updateSignals(nextSignals)
        setSignalFeedError('')
      }, (reason) => {
        setSignals([])
        setSignalFeedError(`Could not read signals from Firebase: ${reason.message}`)
      })
    }
    const controller = new AbortController()
    let active = true
    let inFlight = false
    const loadSignals = async () => {
      if (inFlight) return
      inFlight = true
      try {
        const token = await user!.getIdToken()
        const response = await fetch(apiUrl(`/api/signals/published?symbol=${encodeURIComponent(symbol)}`), {
          signal: controller.signal,
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        })
        if (!response.ok) throw new Error('Could not load approved signal feed.')
        const data = await response.json() as { signals: Signal[] }
        if (active) updateSignals(data.signals ?? [])
      } catch {
        if (active && !controller.signal.aborted) setSignals([])
      } finally {
        inFlight = false
      }
    }
    void loadSignals()
    const interval = window.setInterval(() => void loadSignals(), 5_000)
    return () => { active = false; controller.abort(); window.clearInterval(interval) }
  }, [symbol, updateSignals, user])

  useEffect(() => {
    if (!profilesDb) return
    return onValue(ref(profilesDb, `manualSignals/${signalSymbolKey(symbol)}`), (snapshot) => {
      const value = snapshot.val() as Record<string, unknown> | null
      const trades = value
        ? Object.entries(value)
          .filter((entry): entry is [string, ManualTrade] => isManualTrade(entry[1]))
          .map(([id, trade]) => ({ ...trade, id }))
          .sort((left, right) => right.entry_time - left.entry_time)
        : []
      setManualTrades(trades)
      setManualTradeError('')
    }, (reason) => {
      setManualTrades([])
      setManualTradeError(`Could not read manual trades from Firebase: ${reason.message}`)
    })
  }, [symbol])

  useEffect(() => {
    if (profilesDb) {
      setChartState('Waiting for chart data from the MT5 laptop')
      return onValue(ref(profilesDb, `market/${signalSymbolKey(symbol)}`), (snapshot) => {
        const value = snapshot.val() as { candles?: Record<string, Candle> | Candle[]; updatedAt?: number } | null
        const storedCandles = value?.candles
        const cutoff = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60
        const nextCandles = (Array.isArray(storedCandles)
          ? storedCandles
          : storedCandles && typeof storedCandles === 'object'
            ? Object.values(storedCandles)
            : [])
          .filter(isCandle)
          .filter((candle) => candle.time >= cutoff)
          .sort((a, b) => a.time - b.time)
        setCandles(nextCandles)
        setChartState(nextCandles.length ? '' : 'Waiting for chart data from the MT5 laptop')
        setUpdatedAt(value?.updatedAt ? new Date(value.updatedAt * 1000) : null)
      }, (reason) => {
        setCandles([])
        setChartState(`Could not read chart data from Firebase: ${reason.message}`)
      })
    }

    const controller = new AbortController()
    let mounted = true
    const loadChart = async () => {
      setChartState('Loading market data')
      try {
        const token = await user!.getIdToken()
        const end = Math.floor(Date.now() / 1000)
        const start = end - 24 * 60 * 60
        const response = await fetch(apiUrl(`/api/history?symbol=${encodeURIComponent(symbol)}&timeframe=5m&start=${start}&end=${end}`), { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } })
        if (!response.ok) throw new Error('MT5 history is not available. Check the terminal connection.')
        const result = await response.json() as { bars: Candle[] }
        if (!mounted) return
        setCandles(result.bars ?? [])
        setChartState(result.bars?.length ? '' : 'No market bars returned for this symbol.')
        setUpdatedAt(new Date())
      } catch (reason) {
        if (mounted && !controller.signal.aborted) setChartState(reason instanceof Error ? reason.message : 'Could not load MT5 history.')
      }
    }
    void loadChart()
    const interval = window.setInterval(() => void loadChart(), 30_000)
    return () => { mounted = false; controller.abort(); window.clearInterval(interval) }
  }, [symbol, user])

  useEffect(() => {
    const controller = new AbortController()
    const end = Math.floor(Date.now() / 1000)
    const start = end - 30 * 24 * 60 * 60
    const loadStats = async () => {
      try {
        const token = await user!.getIdToken()
        const response = await fetch(apiUrl(`/api/backtest?symbol=${encodeURIComponent(symbol)}&htf_timeframe=5m&start=${start}&end=${end}`), { signal: controller.signal, headers: { Authorization: `Bearer ${token}` } })
        if (!response.ok) throw new Error('Backtest summary unavailable')
        const result = await response.json() as { session_results: SessionSummary[] }
        setSessions(result.session_results ?? [])
      } catch {
        if (!controller.signal.aborted) setSessions([])
      }
    }
    void loadStats()
    return () => controller.abort()
  }, [symbol, user])

  useEffect(() => {
    if (currentPage !== 'home' || !chartNode.current) return
    const chart = createChart(chartNode.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: '#ffffff' }, textColor: '#52644d', fontFamily: 'DM Mono, monospace', fontSize: 10 },
      localization: { locale: 'en-GB', timeFormatter: formatColomboTime },
      grid: { vertLines: { color: '#edf1e9' }, horzLines: { color: '#edf1e9' } },
      rightPriceScale: { borderColor: '#dce4d8' },
      timeScale: { borderColor: '#dce4d8', timeVisible: true, secondsVisible: false, tickMarkFormatter: formatColomboTick },
      crosshair: { vertLine: { color: '#1F7D53' }, horzLine: { color: '#1F7D53' } },
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#1F7D53', downColor: '#c65e4b', borderVisible: false,
      wickUpColor: '#255F38', wickDownColor: '#c65e4b',
    })
    chartRef.current = chart
    candleSeriesRef.current = series
    return () => {
      markersRef.current?.detach()
      markersRef.current = null
      chartRef.current = null
      candleSeriesRef.current = null
      renderedCandlesRef.current = []
      chartInitializedRef.current = false
      chart.remove()
    }
  }, [currentPage])

  useEffect(() => {
    const series = candleSeriesRef.current
    if (!series || !candles.length) return
    const previous = renderedCandlesRef.current
    const previousLast = previous.at(-1)
    const previousLastIndex = previousLast
      ? candles.findIndex((candle) => candle.time === previousLast.time)
      : -1
    if (!previousLast || previousLastIndex < 0 || candles[0].time !== previous[0].time) {
      series.setData(candles.map((candle) => ({ ...candle, time: candle.time as UTCTimestamp })))
      if (!chartInitializedRef.current) {
        chartRef.current?.timeScale().fitContent()
        chartInitializedRef.current = true
      }
    } else {
      for (const candle of candles.slice(previousLastIndex)) {
        series.update({ ...candle, time: candle.time as UTCTimestamp })
      }
    }
    renderedCandlesRef.current = candles
  }, [candles, currentPage])

  useEffect(() => {
    const series = candleSeriesRef.current
    if (!series) return
    const markers = signals.flatMap((signal) => {
      const candle = findSignalCandle(candles, signal.entry_time)
      return candle ? [{
        time: candle.time as UTCTimestamp,
        position: signal.direction === 'buy' ? 'belowBar' as const : 'aboveBar' as const,
        color: signal.direction === 'buy' ? '#1F7D53' : '#c65e4b',
        shape: signal.direction === 'buy' ? 'arrowUp' as const : 'arrowDown' as const,
        text: signal.direction.toUpperCase(),
      }] : []
    }).sort((left, right) => left.time - right.time)
    if (markersRef.current) markersRef.current.setMarkers(markers)
    else markersRef.current = createSeriesMarkers(series, markers)
  }, [candles, currentPage, signals])

  function chooseSymbol(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next = symbolInput.trim().toUpperCase()
    if (/^[A-Z0-9._#-]{2,20}$/.test(next)) {
      setSignals([])
      setSymbol(next)
    }
  }

  async function copyPaymentAddress() {
    if (!navigator.clipboard?.writeText) {
      setPaymentCopyStatus('unsupported')
      return
    }
    try {
      await navigator.clipboard.writeText(USDT_TRON_DEPOSIT_ADDRESS)
      setPaymentCopyStatus('copied')
    } catch {
      setPaymentCopyStatus('failed')
    }
  }

  async function toggleBrowserNotifications() {
    if (!import.meta.env.PROD) {
      setPushMessage('Browser push can be enabled on the deployed HTTPS website.')
      return
    }
    if (!user || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setPushMessage('Browser notifications are not supported here.')
      return
    }
    if (!profilesDb) {
      setPushMessage('Firebase is not configured for browser notifications.')
      return
    }
    const vapidPublicKey = import.meta.env.VITE_WEB_PUSH_VAPID_PUBLIC_KEY
    if (!vapidPublicKey) {
      setPushMessage('Browser push is not configured yet. Contact the administrator.')
      return
    }
    setPushBusy(true)
    setPushMessage('')
    try {
      if (!pushEnabled && Notification.permission !== 'granted') {
        const permission = await Notification.requestPermission()
        if (permission !== 'granted') {
          setPushMessage(permission === 'denied' ? 'Allow notifications in your browser settings to enable alerts.' : 'Notification permission was not granted.')
          return
        }
      }

      const registration = await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      if (subscription && pushEnabled) {
        const snapshot = await get(ref(profilesDb, `users/${user.uid}/pushSubscriptions`))
        const stored = readPushSubscriptions(snapshot.val())
        const slot = stored.find((item) => item.endpoint === subscription!.endpoint)?.slot
        if (slot) await remove(ref(profilesDb, `users/${user.uid}/pushSubscriptions/${slot}`))
        await subscription.unsubscribe()
        setPushEnabled(false)
        setPushMessage('Browser notifications are off.')
        return
      }

      let createdSubscription = false
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeVapidPublicKey(vapidPublicKey),
        })
        createdSubscription = true
      }
      const serialized = subscription.toJSON()
      const endpoint = serialized.endpoint
      const p256dh = serialized.keys?.p256dh
      const auth = serialized.keys?.auth
      if (!endpoint || !p256dh || !auth) throw new Error('The browser returned an incomplete push subscription.')
      const snapshot = await get(ref(profilesDb, `users/${user.uid}/pushSubscriptions`))
      const stored = readPushSubscriptions(snapshot.val())
      const existingSlot = stored.find((item) => item.endpoint === endpoint)?.slot
      const slot = existingSlot ?? Array.from({ length: 10 }, (_, index) => `slot_${index}`)
        .find((candidate) => !stored.some((item) => item.slot === candidate))
      if (!slot) {
        if (createdSubscription) await subscription.unsubscribe()
        throw new Error('Browser notifications are enabled on the maximum of 10 devices for this account.')
      }
      try {
        await set(ref(profilesDb, `users/${user.uid}/pushSubscriptions/${slot}`), {
          endpoint,
          keys: { p256dh, auth },
        })
      } catch (reason) {
        if (createdSubscription) await subscription.unsubscribe()
        throw reason
      }
      setPushEnabled(true)
      setPushMessage('Browser notifications are on.')
    } catch (reason) {
      setPushMessage(reason instanceof Error ? reason.message : 'Could not update browser notification settings.')
    } finally {
      setPushBusy(false)
    }
  }

  return <div className="desk-shell member-site">
    <header className="desk-topbar member-topbar"><a className="brand" href={memberPageHref('home')} onClick={(event) => handleMemberPageClick(event, 'home')} aria-label="NextGen Signal Desk"><img className="brand-logo" src={appPath('nextgen-mark.svg')} alt="" /><span className="brand-name">NextGen</span></a>{renderMemberNav('desktop-member-nav')}<div className="topbar-actions"><span className="connection-label"><i /> LIVE ENGINE</span>{isAdmin && <a className="icon-control" href={appPath('admin.html')} aria-label="Admin management" title="Admin management"><ShieldCheck size={16} /></a>}<button className={`icon-control notification-bell-control ${pushEnabled ? 'alerts-enabled' : ''}`} type="button" aria-label={`${pushEnabled ? 'Turn off browser notifications' : 'Enable browser notifications'}${unreadMessageCount ? `; ${unreadMessageCount} unread messages` : ''}`} title={unreadMessageCount ? `${unreadMessageCount} unread messages` : pushEnabled ? 'Browser notifications enabled' : 'Enable browser notifications'} onClick={() => void toggleBrowserNotifications()} disabled={pushBusy}><Bell size={16} />{unreadMessageCount > 0 && <span className="notification-unread-badge" aria-hidden="true">{unreadMessageCount > 9 ? '9+' : unreadMessageCount}</span>}</button><a className="icon-control account-settings-control" href={memberPageHref('settings')} onClick={(event) => handleMemberPageClick(event, 'settings')} aria-label="Account settings" title="Account settings"><UserRound size={17} /></a><button className="icon-control" type="button" aria-label="Sign out" title="Sign out" onClick={() => void logout()}><LogOut size={17} /></button></div></header>
    {subscriptionNotice && <div className="subscription-expiry-notice" role="alert">{subscriptionNotice}</div>}
    {pushMessage && <div className="notification-preference" role="status">{pushMessage}<button type="button" aria-label="Dismiss notification message" onClick={() => setPushMessage('')}><X size={14} /></button></div>}
    <main className="desk-content">
      <div className="desk-title-row page-title-row"><div><span className="eyebrow">{currentPage === 'home' ? <>MARKET OVERVIEW <b>/</b> {symbol}</> : `MEMBER AREA / ${memberNavItems.find((item) => item.id === currentPage)?.label.toUpperCase()}`}</span><h1>{currentPage === 'home' ? `Good day, ${profile.fullName.split(' ')[0]}` : memberPageTitles[currentPage].title}</h1><p>{currentPage === 'home' ? 'Your live GOLD chart, confirmed signals, and market context in one place.' : memberPageTitles[currentPage].description}</p></div>{currentPage === 'home' && <form className="symbol-picker" onSubmit={chooseSymbol}><label htmlFor="symbol-input">SYMBOL</label><input id="symbol-input" value={symbolInput} onChange={(event) => setSymbolInput(event.target.value)} aria-label="Market symbol" /><button type="submit" title="Load symbol" aria-label="Load symbol"><RefreshCw size={15} /></button></form>}</div>
      {currentPage === 'home' && <section className="market-layout member-home-section" aria-label="Live market and signals">
        <div className="market-chart-panel"><div className="panel-heading"><div><span className="eyebrow">{symbol} · M5</span><h2>Price action</h2></div><span className="readonly-tag">READ ONLY</span></div><div className="market-chart-wrap"><div className="market-chart" ref={chartNode} />{chartState && <div className="chart-overlay-state"><Activity size={18} /><span>{chartState}</span></div>}</div><div className="chart-note"><span>MT5 market feed <b>·</b> 5-minute candles</span><span>{updatedAt ? `Updated ${new Intl.DateTimeFormat('en-LK', { timeZone: 'Asia/Colombo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(updatedAt)} LK` : 'Awaiting feed'}</span></div></div>
        <aside className="signal-rail"><div className="panel-heading"><div><span className="eyebrow">ENGINE FEED</span><h2>Latest signals <b className="count-badge">{latestSignals.length}</b></h2></div><span className="feed-live"><i /> LIVE</span></div>
          {signalFeedError ? <div className="empty-feed" role="alert"><span className="empty-orbit"><CircleAlert size={18} /></span><strong>Signal feed unavailable</strong><span>{signalFeedError}</span></div> : latestSignals.length ? <div className="signal-cards">{latestSignals.map((signal) => <SignalCard key={`${signal.entry_time}-${signal.direction}`} signal={signal} />)}</div> : <div className="empty-feed"><span className="empty-orbit"><Activity size={18} /></span><strong>No confirmed signals</strong><span>New engine signals appear here when the admin relay is running.</span></div>}
        </aside>
      </section>}
      {currentPage === 'home' && <ManualTradesPanel trades={manualTrades} error={manualTradeError} symbol={symbol} latestOnly onNavigate={handleMemberPageClick} />}
      {currentPage === 'analysis' && <section className="member-section analysis-section">
        <div className="section-heading"><div><span className="eyebrow">SETUP BREAKDOWN</span><h2>Trade analysis</h2></div><span className="section-caption">Signal rules and recent session results</span></div>
        {latestSignals[0] && <TradeAnalysis signal={latestSignals[0]} />}
        <ManualTradesPanel trades={manualTrades} error={manualTradeError} symbol={symbol} onNavigate={handleMemberPageClick} />
        <div className="session-section"><div className="section-heading"><div><span className="eyebrow">LAST 30 DAYS · 1R TARGET</span><h2>Session performance</h2></div><span className="section-caption">Historical backtest · not a forecast</span></div><div className="session-grid">{['Asian', 'London', 'New York', 'IB'].map((session) => <SessionCard key={session} session={session} item={sessions.find((result) => result.target_r === 1 && result.session === session)} />)}</div></div>
      </section>}
      {currentPage === 'messages' && <section className="member-section messages-section" aria-label="Messages from the administrator">
        <div className="section-heading"><div><span className="eyebrow">ADMIN UPDATES</span><h2>Messages</h2></div><span className="section-caption">Enable browser notifications with the bell icon for alerts.</span></div>
        {messageReadError && <div className="empty-feed" role="alert"><CircleAlert size={18} /><span>{messageReadError}</span></div>}
        {adminMessagesError
          ? <div className="empty-feed" role="alert"><CircleAlert size={18} /><strong>Messages unavailable</strong><span>{adminMessagesError}</span></div>
          : adminMessages.length
            ? <div className="member-message-list" aria-live="polite">{adminMessages.map((message) => <article className="member-message-card" key={message.id}>
              <time dateTime={new Date(message.createdAt).toISOString()}>{new Date(message.createdAt).toLocaleString()}</time>
              <p>{message.text}</p>
            </article>)}</div>
            : <div className="messages-empty"><MessageCircle size={20} /><strong>No messages yet</strong><span>Messages from the administrator will appear here.</span></div>}
      </section>}
      {currentPage === 'guide' && <section className="member-section guide-section">
        <div className="section-heading"><div><span className="eyebrow">QUICK START</span><h2>How to read a signal</h2></div><span className="section-caption">A simple guide for the signal desk</span></div>
        <div className="guide-grid">
          <article className="info-card"><span className="info-emoji" aria-hidden="true">🧭</span><div><h3>Direction & setup</h3><p>BUY and SELL signals are generated from completed M5 candles after the strategy confirms its sweep and structure-break rules.</p></div></article>
          <article className="info-card"><span className="info-emoji" aria-hidden="true">🎯</span><div><h3>Entry, stop & targets</h3><p>Review the entry, stop loss, and 1R/2R reference targets together. A stop level helps describe risk; it cannot guarantee an execution price.</p></div></article>
          <article className="info-card"><span className="info-emoji" aria-hidden="true">🕰️</span><div><h3>Local market time</h3><p>Chart labels and signal times use Sri Lanka time (Asia/Colombo, UTC+05:30).</p></div></article>
          <article className="info-card"><span className="info-emoji" aria-hidden="true">🛡️</span><div><h3>You stay in control</h3><p>The app shows read-only market information and does not place or manage MT5 orders. Check your own plan before acting.</p></div></article>
        </div>
      </section>}
      {currentPage === 'plans' && <section className="member-section plans-section">
        <div className="section-heading"><div><span className="eyebrow">MEMBER ACCESS</span><h2>Choose your plan</h2></div><span className="section-caption">Both plans include the same signal desk features</span></div>
        <div className="plans-grid">
          <article className="plan-card"><span className="plan-emoji" aria-hidden="true">🌱</span><span className="plan-duration">MONTHLY</span><h3>1 month</h3><p className="plan-price">$20 <small>/ month</small></p><ul><li>Live GOLD signals</li><li>M5 chart and trade levels</li><li>Session performance</li></ul></article>
          <article className="plan-card featured"><span className="plan-emoji" aria-hidden="true">✨</span><span className="plan-duration">BEST VALUE</span><h3>3 months</h3><p className="plan-price">$55 <small>/ 3 months</small></p><ul><li>Live GOLD signals</li><li>M5 chart and trade levels</li><li>Session performance</li></ul></article>
        </div>
        <section className="payment-panel" aria-label="USDT payment details">
          <div className="payment-qr-frame">
            <img src={appPath('usdt-tron-deposit.png')} alt="USDT deposit QR code for the TRON (TRC20) network" />
          </div>
          <div className="payment-details">
            <span className="eyebrow">USDT DEPOSIT</span>
            <h3>Pay using TRON (TRC20)</h3>
            <dl className="payment-detail-list">
              <div><dt>Asset</dt><dd>USDT</dd></div>
              <div><dt>Network</dt><dd>TRX — Tron (TRC20)</dd></div>
            </dl>
            <div className="payment-address">
              <span>Deposit address</span>
              <div className="payment-address-row">
                <code>{USDT_TRON_DEPOSIT_ADDRESS}</code>
                <button className="payment-copy-button" type="button" onClick={() => void copyPaymentAddress()} aria-label="Copy USDT deposit address" title="Copy deposit address">
                  {paymentCopyStatus === 'copied' ? <Check size={14} /> : <Copy size={14} />}
                  <span>{paymentCopyStatus === 'copied' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              {paymentCopyStatus !== 'idle' && <span className={`payment-copy-status ${paymentCopyStatus === 'copied' ? 'success' : 'error'}`} role="status">
                {paymentCopyStatus === 'copied'
                  ? 'Deposit address copied.'
                  : paymentCopyStatus === 'unsupported'
                    ? 'Clipboard copy is unavailable. Select the address to copy it manually.'
                    : 'Could not copy the address. Select it and copy manually.'}
              </span>}
            </div>
            <p className="payment-warning">Send USDT only through the TRON (TRC20) network. Do not send funds over another network.</p>
            <p className="payment-confirmation">Plans are priced in USD. Contact support to confirm the USDT amount and request activation after payment.</p>
            <a className="whatsapp-contact-button payment-contact-button" href="https://wa.me/message/KPW775YJQ5Y6K1" target="_blank" rel="noopener noreferrer"><MessageCircle size={16} aria-hidden="true" /> Confirm payment on WhatsApp</a>
          </div>
        </section>
      </section>}
      {currentPage === 'about' && <section className="member-section about-section">
        <div className="section-heading"><div><span className="eyebrow">ABOUT NEXTGEN GOLD</span><h2>Analyze Smarter. Trade Smarter.</h2></div><span className="section-caption">Research, analysis, and support</span></div>
        <div className="about-grid">
          <article className="about-card about-product"><span className="info-emoji" aria-hidden="true">📊</span><div><h3>About the platform</h3><p><strong>NextGen Gold Advisor</strong> is an AI-powered gold market analysis platform combining statistical intelligence, advanced trading methodologies, and experienced market insights.</p><p>Supported by a team with academic backgrounds in Statistics and Computer Science and experienced market analysts, we deliver structured gold market analysis using SMC, ICT, Price Action, Liquidity, and Order Flow methodologies.</p><p>With 24/7 customer support, we are committed to making market insights accessible and helping traders approach the gold market with greater knowledge, confidence, and discipline.</p><p><strong>Analyze Smarter. Trade Smarter.</strong></p></div></article>
          <article className="about-card about-contact"><MessageCircle className="info-emoji" aria-hidden="true" /><div><h3>Contact us</h3><p>For questions or support, message our team on WhatsApp.</p><a className="whatsapp-contact-button" href="https://wa.me/message/KPW775YJQ5Y6K1" target="_blank" rel="noopener noreferrer"><MessageCircle size={16} aria-hidden="true" /> Chat with us on WhatsApp</a></div></article>
        </div>
      </section>}
      {currentPage === 'settings' && <SettingsPage profile={profile} />}
      <div className="desk-disclaimer"><CircleAlert size={14} /><span>Signals are informational, not financial advice. NextGen Gold does not place or manage orders. Historical results do not guarantee future outcomes.</span></div>
    </main>
    <footer className="desk-footer"><span>NEXTGEN GOLD SIGNAL DESK</span><span>ASIA/COLOMBO <b>·</b> {profile.fullName}</span></footer>
    {renderMobileNav()}
    {signalNotice && <div className={`signal-toast ${signalNotice.direction}`} role="status"><span className="signal-toast-icon"><Bell size={16} /></span><span><strong>New {signalNotice.direction.toUpperCase()} signal · {signalNotice.symbol ?? symbol}</strong><small>{signalNotice.setup ?? 'Sweep + BOS'} · Entry {signalNotice.entry.toFixed(2)}</small></span><button type="button" aria-label="Dismiss signal notification" onClick={() => setSignalNotice(null)}><X size={15} /></button></div>}
  </div>
}

function TradeAnalysis({ signal }: { signal: Signal }) {
  const risk = Math.abs(signal.entry - signal.stop)
  const targetOne = signal.direction === 'buy' ? signal.entry + risk : signal.entry - risk
  const targetTwo = signal.direction === 'buy' ? signal.entry + risk * 2 : signal.entry - risk * 2
  const hideBarTuningLabel = (text: string) => text
    .replace(/\b\d+\s*-\s*bar\s+sweep\s*\+\s*\d+\s*-\s*bar(?:\s+BOS)?\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const setupLabel = signal.setup ? hideBarTuningLabel(signal.setup) : ''
  const description = signal.signal_strength ?? signal.key_source
  const descriptionLabel = description ? hideBarTuningLabel(description) : ''
  return <article className={`trade-analysis-card ${signal.direction}`}>
    <div className="trade-analysis-copy"><span className={`side-pill ${signal.direction}`}>{signal.direction.toUpperCase()} · {signal.symbol ?? 'GOLD'}</span><span className="analysis-session">{signal.session_name || 'Session not specified'}</span><h3>{setupLabel || (signal.setup ? 'Confirmed setup' : 'M5 Sweep + BOS')}</h3><p>{descriptionLabel || 'Confirmed setup based on the configured strategy rules.'}</p></div>
    <div className="trade-analysis-levels"><Level label="ENTRY" value={signal.entry} /><Level label="STOP LOSS" value={signal.stop} /><Level label="RISK DISTANCE" value={risk} /><Level label="TP 1 · 1R" value={targetOne} /><Level label="TP 2 · 2R" value={targetTwo} /></div>
  </article>
}

function ManualTradesPanel({ trades, error, symbol, latestOnly = false, onNavigate }: {
  trades: ManualTrade[]
  error: string
  symbol: string
  latestOnly?: boolean
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, page: MemberPage) => void
}) {
  const visibleTrades = latestOnly ? trades.slice(0, 3) : trades
  return <div className={`manual-trades-panel${latestOnly ? ' home-manual-trades-panel' : ''}`}>
    <div className="section-heading">
      <div><span className="eyebrow">ADMIN-PUBLISHED</span><h2>Manual trades <b className="count-badge">{trades.length}</b></h2></div>
      <div className="manual-trades-header-actions">
        {latestOnly && <a className="manual-trades-view-all" href={memberPageHref('analysis')} onClick={(event) => onNavigate(event, 'analysis')}>View all</a>}
        <span className="manual-badge">MANUAL ONLY</span>
      </div>
    </div>
    {error
      ? <div className="manual-trades-empty" role="alert">{error}</div>
      : visibleTrades.length
        ? <div className="manual-trade-cards">{visibleTrades.map((trade) => <ManualTradeCard key={trade.id} trade={trade} />)}</div>
        : <div className="manual-trades-empty">No manual trades published for {symbol}.</div>}
  </div>
}

function ManualTradeCard({ trade }: { trade: ManualTrade }) {
  return <article className={`manual-trade-card ${trade.direction}`}>
    <div className="manual-trade-heading">
      <span className={`side-pill ${trade.direction}`}>{trade.direction.toUpperCase()} · {trade.symbol}</span>
      <span className="manual-badge">MANUAL TRADE</span>
      <time>{new Date(trade.entry_time * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</time>
    </div>
    <div className="manual-trade-levels">
      <Level label="ENTRY" value={trade.entry} />
      <Level label="STOP LOSS" value={trade.stop} />
      <Level label="TAKE PROFIT" value={trade.target} />
    </div>
  </article>
}

function SignalCard({ signal }: { signal: Signal }) {
  const distance = Math.abs(signal.entry - signal.stop)
  const tp1 = signal.direction === 'buy' ? signal.entry + distance : signal.entry - distance
  const tp2 = signal.direction === 'buy' ? signal.entry + distance * 2 : signal.entry - distance * 2
  const finished = signal.outcome !== 'open' && signal.outcome !== undefined
  return <article className={`signal-card ${signal.direction}`}><div className="signal-card-head"><span className={`side-pill ${signal.direction}`}>{signal.direction === 'buy' ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}{signal.direction.toUpperCase()}</span><span className="signal-time">{new Date(signal.entry_time * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span></div><strong className="signal-setup">{signal.setup ?? signal.session_name ?? 'Sweep + BOS setup'}</strong><div className="level-grid"><Level label="ENTRY" value={signal.entry} /><Level label="STOP LOSS" value={signal.stop} /></div><div className="target-grid"><div><span>TP 1 <b>1:1</b></span><strong>{tp1.toFixed(2)}</strong></div><div><span>TP 2 <b>1:2</b></span><strong>{tp2.toFixed(2)}</strong></div></div>{finished && <div className={`signal-result ${signal.outcome}`}>{signal.outcome === 'target' ? 'TARGET HIT' : 'STOP HIT'}</div>}</article>
}

function Level({ label, value }: { label: string; value: number }) {
  return <div className="signal-level"><span>{label}</span><strong>{value.toFixed(2)}</strong></div>
}

function SessionCard({ session, item }: { session: string; item?: SessionSummary }) {
  const trades = item?.summary.trades ?? 0
  const winRate = trades ? Math.max(0, Math.min(100, item?.summary.win_rate ?? 0)) : 0
  return <article className="session-card"><div className="session-card-top"><strong>{session}</strong><span>{trades} trades</span></div><div className="session-stat-row"><div className="win-donut" style={{ background: trades ? `conic-gradient(#1F7D53 ${winRate}%, #c65e4b 0)` : 'conic-gradient(#dce4d8 100%, #dce4d8 0)' }}><div>{trades ? `${winRate.toFixed(0)}%` : '—'}</div></div><div className="session-counts"><span><i className="win-dot" />Wins <b>{item?.summary.wins ?? 0}</b></span><span><i className="loss-dot" />Losses <b>{item?.summary.losses ?? 0}</b></span></div></div><div className="session-card-foot"><span>WIN RATE</span><span>{trades ? `${winRate.toFixed(1)}%` : 'NO DATA'}</span></div></article>
}

function SettingsPage({ profile }: { profile: UserProfile }) {
  const { changePassword } = useAuth()
  const [currentPassword, setCurrentPassword] = useState('')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setMessage('')
    try {
      await changePassword(currentPassword, password)
      setCurrentPassword('')
      setPassword('')
      setMessage('Password updated.')
    } catch (reason) {
      setMessage(firebaseMessage(reason))
    } finally {
      setBusy(false)
    }
  }
  return <section className="member-section settings-page"><div className="settings-card"><div className="modal-heading"><div><span className="eyebrow">ACCOUNT</span><h2>Profile & security</h2></div></div><div className="profile-details"><span><small>FULL NAME</small><b>{profile.fullName}</b></span><span><small>EMAIL</small><b>{profile.email}</b></span><span><small>PHONE</small><b>{profile.phone}</b></span><span><small>NIC</small><b>{maskNic(profile.nic)}</b></span></div><form className="password-form" onSubmit={(event) => void submit(event)}><label htmlFor="current-password">Change password</label><div className="password-fields"><input id="current-password" type="password" autoComplete="current-password" required value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} placeholder="Current password" /><input aria-label="New password" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="New password, at least 8 characters" /><button className="primary-button" type="submit" disabled={busy}>{busy ? 'Updating…' : 'Update password'}</button></div>{message && <small className="password-message" role="status">{message}</small>}</form></div></section>
}

function Brand() {
  return <a className="brand" href={appPath()} aria-label="NextGen"><img className="brand-logo" src={appPath('nextgen-mark.svg')} alt="" /><span className="brand-name">NextGen</span></a>
}

function maskNic(nic: string) {
  return nic.length > 4 ? `${'•'.repeat(nic.length - 4)}${nic.slice(-4)}` : nic
}

function isSignal(value: unknown): value is Signal {
  if (!value || typeof value !== 'object') return false
  const signal = value as Partial<Signal>
  return (signal.direction === 'buy' || signal.direction === 'sell') && typeof signal.entry_time === 'number' && typeof signal.entry === 'number' && typeof signal.stop === 'number'
}

function isManualTrade(value: unknown): value is ManualTrade {
  if (!isSignal(value) || !value || typeof value !== 'object') return false
  const trade = value as Partial<ManualTrade>
  return trade.source === 'manual'
    && typeof trade.target === 'number'
    && typeof trade.symbol === 'string'
}

function decodeVapidPublicKey(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const decoded = window.atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

function readPushSubscriptions(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.entries(value).map(([slot, item]) => ({
    slot,
    endpoint: item && typeof item === 'object' && !Array.isArray(item) && 'endpoint' in item && typeof item.endpoint === 'string'
      ? item.endpoint
      : null,
  }))
}

function isCandle(value: unknown): value is Candle {
  if (!value || typeof value !== 'object') return false
  const candle = value as Partial<Candle>
  return typeof candle.time === 'number'
    && typeof candle.open === 'number'
    && typeof candle.high === 'number'
    && typeof candle.low === 'number'
    && typeof candle.close === 'number'
    && typeof candle.volume === 'number'
}

function firebaseMessage(reason: unknown) {
  if (!(reason instanceof Error)) return 'Something went wrong. Please try again.'
  const code = 'code' in reason ? String(reason.code) : ''
  if (code.includes('auth/invalid-credential') || code.includes('auth/wrong-password') || code.includes('auth/user-not-found')) return 'Email or password is incorrect.'
  if (code.includes('auth/email-already-in-use')) return 'This email is already registered. Sign in instead.'
  if (code.includes('auth/weak-password')) return 'Use a stronger password with at least 8 characters.'
  if (code.includes('auth/requires-recent-login')) return 'Sign out and sign back in before changing your password.'
  if (code.includes('permission-denied')) return 'Firebase denied access. Check the Realtime Database rules.'
  return reason.message
}
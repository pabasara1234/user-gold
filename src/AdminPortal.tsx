import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { get, onValue, push, ref, remove, set, update, serverTimestamp } from 'firebase/database'
import { CircleAlert, LogOut, Radio, RefreshCw, ShieldCheck, Trash2, UserCheck, UserX } from 'lucide-react'
import { AuthProvider } from './auth'
import { useAuth, type UserProfile } from './auth-context'
import { isAdminMessage, type AdminMessage } from './admin-messages'
import { adminProfilesDb, adminUids, firebaseReady, signalSymbolKey } from './firebase'
import { apiUrl, appPath } from './deployment'

const SYMBOL_PATTERN = /^[A-Z0-9._#-]{2,20}$/
const QUICK_ADMIN_MESSAGES = [
  {
    id: 'buy-trend-risk',
    title: 'BUY trend warning',
    messages: {
      si: 'දැන් BUY trade එක අවදානම්; trend එක SELL පැත්තටයි.',
      en: 'BUY trades are risky right now; the trend favors SELL.',
      ta: 'இப்போது BUY trade ஆபத்தானது; trend SELL பக்கம் உள்ளது.',
    },
  },
  {
    id: 'sell-trend-risk',
    title: 'SELL trend warning',
    messages: {
      si: 'දැන් SELL trade එක අවදානම්; trend එක BUY පැත්තටයි.',
      en: 'SELL trades are risky right now; the trend favors BUY.',
      ta: 'இப்போது SELL trade ஆபத்தானது; trend BUY பக்கம் உள்ளது.',
    },
  },
  {
    id: 'hold-trade',
    title: 'Hold trade',
    messages: {
      si: 'Trade එක hold කරගෙන confirmation එක ලැබෙනතුරු ඉන්න.',
      en: 'Hold the trade and wait for confirmation.',
      ta: 'Trade-ஐ hold செய்து confirmation கிடைக்கும் வரை காத்திருக்கவும்.',
    },
  },
  {
    id: 'break-even',
    title: 'Move stop to break-even',
    messages: {
      si: 'Stop loss එක break-even මට්ටමට ගෙනයන්න.',
      en: 'Move your stop loss to break-even.',
      ta: 'Stop loss-ஐ break-even நிலைக்கு மாற்றுங்கள்.',
    },
  },
  {
    id: 'fake-setup',
    title: 'Fake setup warning',
    messages: {
      si: 'මේ setup එක fake විය හැකියි; trade එකට ඇතුළු නොවන්න.',
      en: 'This setup may be fake; do not enter the trade.',
      ta: 'இந்த setup போலியானதாக இருக்கலாம்; trade-இல் நுழைய வேண்டாம்.',
    },
  },
  {
    id: 'trade-risk',
    title: 'Risk warning',
    messages: {
      si: 'Trade එක අවදානම්; පරෙස්සමින් trade කරන්න.',
      en: 'This trade is risky; trade with caution.',
      ta: 'இந்த trade ஆபத்தானது; கவனமாக trade செய்யுங்கள்.',
    },
  },
  {
    id: 'book-profit',
    title: 'Book profit',
    messages: {
      si: 'දැනට ලාභය ලබාගෙන profit book කරගන්න.',
      en: 'Book the profit now.',
      ta: 'இப்போது லாபத்தை உறுதி செய்து கொள்ளுங்கள்.',
    },
  },
  {
    id: 'book-half-profit',
    title: 'Book 50% of profit',
    messages: {
      si: 'ලාභයෙන් 50%ක් book කරගන්න.',
      en: 'Book 50% of the profit.',
      ta: 'லாபத்தில் 50%-ஐ உறுதி செய்து கொள்ளுங்கள்.',
    },
  },
  {
    id: 'good-morning',
    title: 'Good morning',
    messages: {
      si: 'සුබ උදෑසනක්! අද දවස සාර්ථක trading දවසක් වේවා.',
      en: 'Good morning! Wishing you a successful trading day.',
      ta: 'காலை வணக்கம்! இன்று வெற்றிகரமான trading நாளாக அமையட்டும்.',
    },
  },
] as const
type ManagedUser = UserProfile & { reviewedAt?: number }
type EngineSignal = { direction: 'buy' | 'sell'; entry_time: number; entry: number; stop: number; [key: string]: unknown }
type RelayStatus = { running: boolean; updatedAt: number; signalCount: number; lastError?: string }
type ManualTrade = { id: string; direction: 'buy' | 'sell'; entry_time: number; entry: number; stop: number; target: number; symbol: string; source: 'manual'; setup?: string; outcome?: string; created_by?: string }
type ManualNotificationRequest = { symbol: string; trade_id: string; requestedAt: number }
type ManualNotificationResult = {
  notifications: { email_failed: number; push_failed: number; push_sent: number }
  push_recipients: number
  push_pending: boolean
}

type SubscriptionPlan = 'trial7' | 'month1' | 'month3' | 'unlimited'

const SUBSCRIPTION_PLANS: Array<{ value: SubscriptionPlan; label: string; days: number | null }> = [
  { value: 'trial7', label: '7-day free trial', days: 7 },
  { value: 'month1', label: '1 month', days: 30 },
  { value: 'month3', label: '3 months', days: 90 },
  { value: 'unlimited', label: 'Unlimited', days: null },
]

function subscriptionLabel(plan?: SubscriptionPlan) {
  return SUBSCRIPTION_PLANS.find((item) => item.value === plan)?.label ?? 'Lifetime / legacy'
}

function csvCell(value: unknown) {
  const text = value == null ? '' : String(value)
  return `"${text.replaceAll('"', '""')}"`
}

function isManualNotificationRequest(id: string, value: unknown): value is ManualNotificationRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  return request.trade_id === id
    && typeof request.symbol === 'string'
    && SYMBOL_PATTERN.test(request.symbol)
    && typeof request.requestedAt === 'number'
    && Number.isFinite(request.requestedAt)
}

function isManualNotificationResult(value: unknown): value is ManualNotificationResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const result = value as Record<string, unknown>
  const notifications = result.notifications
  if (!notifications || typeof notifications !== 'object' || Array.isArray(notifications)) return false
  const counts = notifications as Record<string, unknown>
  return typeof counts.email_failed === 'number'
    && typeof counts.push_failed === 'number'
    && typeof counts.push_sent === 'number'
    && typeof result.push_recipients === 'number'
    && typeof result.push_pending === 'boolean'
}

function isMissingManualTradeResponse(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && 'detail' in value
    && value.detail === 'Manual trade was not found'
}

function AdminRoot() {
  const { user, loading, isAdmin, login, logout } = useAuth()
  if (!firebaseReady) return <div className="admin-login-screen"><div className="admin-login-panel"><Brand /><span className="eyebrow">CONFIGURATION NEEDED</span><h1>Connect Firebase first</h1><p>Set the Firebase project values before opening access management.</p></div></div>
  if (loading) return <div className="portal-loading"><span className="loader-mark" />Checking administrator access</div>
  if (!user) return <AdminLogin onLogin={login} />
  if (!isAdmin) return <div className="pending-screen"><div className="pending-panel"><Brand /><span className="pending-icon"><UserX size={22} /></span><span className="eyebrow">RESTRICTED</span><h1>Administrator access required</h1><p>This account is not listed as an admin. Sign out and use the designated administrator account.</p><button className="secondary-button" type="button" onClick={() => void logout()}><LogOut size={15} /> Sign out</button></div></div>
  return <AdminDesk adminEmail={user.email ?? ''} logout={logout} />
}

export default function AdminPortal() {
  return <AuthProvider session="admin"><AdminRoot /></AuthProvider>
}

function AdminLogin({ onLogin }: { onLogin: (email: string, password: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    const data = new FormData(event.currentTarget)
    try {
      await onLogin(String(data.get('email') ?? ''), String(data.get('password') ?? ''))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not sign in.')
    } finally {
      setBusy(false)
    }
  }
  return <main className="admin-login-screen"><section className="admin-login-panel"><Brand /><span className="eyebrow">ADMINISTRATOR ACCESS</span><h1>Access management</h1><p>Sign in with the Firebase account whose UID is configured as an admin.</p><form className="auth-form" onSubmit={(event) => void submit(event)}><label>Email address<input name="email" type="email" autoComplete="username" required /></label><label>Password<input name="password" type="password" autoComplete="current-password" required /></label>{error && <div className="form-error"><CircleAlert size={14} />{error}</div>}<button className="primary-button" type="submit" disabled={busy}>{busy ? 'Signing inâ€¦' : 'Sign in'}</button></form><p className="admin-reset-link"><a href={appPath()}>Forgot password? Reset it from member sign-in.</a></p></section></main>
}

function AdminDesk({ adminEmail, logout }: { adminEmail: string; logout: () => Promise<void> }) {
  const { user } = useAuth()
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [search, setSearch] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [workingUid, setWorkingUid] = useState('')
  const [deletingUid, setDeletingUid] = useState('')
  const [relayEnabled, setRelayEnabled] = useState(false)
  const [relaySymbol, setRelaySymbol] = useState('GOLD')
  const [relayUpdated, setRelayUpdated] = useState('Not started')
  const [relayError, setRelayError] = useState('')
  const [relayNotice, setRelayNotice] = useState('')
  const [signalCount, setSignalCount] = useState(0)
  const [relayStatus, setRelayStatus] = useState<RelayStatus | null>(null)
  const [relayBusy, setRelayBusy] = useState(false)
  const [manualSymbol, setManualSymbol] = useState('GOLD')
  const [manualDirection, setManualDirection] = useState<'buy' | 'sell'>('buy')
  const [manualTrades, setManualTrades] = useState<ManualTrade[]>([])
  const [manualBusy, setManualBusy] = useState(false)
  const [manualError, setManualError] = useState('')
  const [manualNotice, setManualNotice] = useState('')
  const [manualQueueNotice, setManualQueueNotice] = useState('')
  const [removingTradeId, setRemovingTradeId] = useState('')
  const [adminMessages, setAdminMessages] = useState<AdminMessage[]>([])
  const [messageDraft, setMessageDraft] = useState('')
  const [selectedQuickMessageId, setSelectedQuickMessageId] = useState('')
  const [messageBusy, setMessageBusy] = useState(false)
  const [messageError, setMessageError] = useState('')
  const [messageNotice, setMessageNotice] = useState('')
  const [deletingMessageId, setDeletingMessageId] = useState('')
  const [now, setNow] = useState(0)
  const relaySignalCount = useRef(0)
  const canRunRelay = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  const filteredUsers = useMemo(() => users.filter((item) => `${item.fullName} ${item.email} ${item.phone}`.toLowerCase().includes(search.toLowerCase())), [users, search])
  const pendingCount = users.filter((item) => item.status === 'pending').length
  const approvedCount = users.filter((item) => item.status === 'approved').length
  const trialCount = users.filter((item) => item.subscriptionPlan === 'trial7' && item.status === 'approved').length
  const validRelaySymbol = SYMBOL_PATTERN.test(relaySymbol)
  const validManualSymbol = SYMBOL_PATTERN.test(manualSymbol)
  const selectedQuickMessage = QUICK_ADMIN_MESSAGES.find((message) => message.id === selectedQuickMessageId)
  const visibleManualTrades = validManualSymbol ? manualTrades.filter((trade) => trade.symbol === manualSymbol) : []
  const relayIsActive = Boolean(relayStatus?.running && now >= relayStatus.updatedAt && now - relayStatus.updatedAt < 15_000)

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 5_000)
    return () => window.clearInterval(interval)
  }, [])

  useEffect(() => {
    if (!adminProfilesDb) return
    return onValue(ref(adminProfilesDb, 'users'), (snapshot) => {
      const value = snapshot.val() as Record<string, ManagedUser> | null
      setUsers(value ? Object.values(value).filter((item) => item && typeof item.uid === 'string') : [])
      setError('')
    }, () => setError('Could not read the profiles database. Check admin UID and database rules.'))
  }, [])

  async function setAccess(target: ManagedUser, status: 'approved' | 'denied' | 'disabled', plan: SubscriptionPlan = 'month1') {
    if (!adminProfilesDb || !user) return
    setWorkingUid(target.uid)
    setError('')
    setNotice('')
    try {
      const now = Date.now()
      const selectedPlan = SUBSCRIPTION_PLANS.find((item) => item.value === plan)
      const updates: Record<string, unknown> = { status, reviewedAt: serverTimestamp(), reviewedBy: user.uid }
      if (status === 'approved') {
        updates.subscriptionPlan = plan
        updates.subscriptionExpiresAt = selectedPlan?.days ? now + selectedPlan.days * 24 * 60 * 60 * 1000 : null
        updates.subscriptionGrantedAt = now
        updates.subscriptionGrantedBy = user.uid
        updates.subscriptionReminderSentAt = null
      }
      await update(ref(adminProfilesDb, `users/${target.uid}`), updates)
      setNotice(status === 'approved'
        ? `${target.fullName} approved for ${subscriptionLabel(plan)}.`
        : `${target.fullName} access revoked.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update user access.')
    } finally {
      setWorkingUid('')
    }
  }

  async function deleteUserProfile(target: ManagedUser) {
    if (!adminProfilesDb || !user) return
    if (adminUids.has(target.uid) || target.uid === user.uid) {
      setError('Administrator accounts cannot be deleted from this panel.')
      return
    }
    const name = target.fullName || target.email || 'this user'
    if (!window.confirm(`Delete ${name}'s Firebase profile and saved profile data? This cannot be undone. Their Firebase sign-in account and password will not be deleted.`)) return

    setDeletingUid(target.uid)
    setError('')
    setNotice('')
    try {
      await remove(ref(adminProfilesDb, `users/${target.uid}`))
      setNotice(`${name}'s Firebase profile data was deleted. Their Firebase sign-in account still exists.`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete the user profile.')
    } finally {
      setDeletingUid('')
    }
  }

  function downloadUsersCsv() {
    const header = ['Name', 'Email', 'Phone', 'NIC', 'Status', 'Plan', 'Expires At', 'Created At']
    const rows = users.map((item) => [
      item.fullName,
      item.email,
      item.phone,
      item.nic,
      item.status,
      subscriptionLabel(item.subscriptionPlan),
      typeof item.subscriptionExpiresAt === 'number'
        ? new Date(item.subscriptionExpiresAt).toISOString()
        : '',
      typeof item.createdAt === 'number'
        ? new Date(item.createdAt).toISOString()
        : '',
    ])
    const csv = [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')
    const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `nextgen-users-${new Date().toISOString().slice(0, 10)}.csv`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  useEffect(() => {
    if (!adminProfilesDb || !user) return
    const controlRef = ref(adminProfilesDb, 'relayControl/active')
    const statusRef = ref(adminProfilesDb, 'relayStatus/active')
    const unsubscribeControl = onValue(controlRef, (snapshot) => {
      const command = snapshot.val() as { enabled?: unknown; symbol?: unknown } | null
      setRelayEnabled(command?.enabled === true)
      if (typeof command?.symbol === 'string' && SYMBOL_PATTERN.test(command.symbol)) {
        setRelaySymbol(command.symbol)
      }
    }, () => setRelayError('Could not read relay control. Check Firebase rules and connection.'))
    const unsubscribeStatus = onValue(statusRef, (snapshot) => {
      const status = snapshot.val() as RelayStatus | null
      if (status && typeof status.updatedAt === 'number') {
        setRelayStatus(status)
        const publishedCount = typeof status.signalCount === 'number' ? status.signalCount : 0
        relaySignalCount.current = publishedCount
        setSignalCount(publishedCount)
        setRelayUpdated(new Date(status.updatedAt).toLocaleTimeString())
        if (status.lastError) setRelayError(status.lastError)
        else setRelayError('')
      } else {
        setRelayStatus(null)
        setSignalCount(0)
        setRelayUpdated('Not started')
      }
    }, () => setRelayError('Could not read relay status. Check Firebase rules and connection.'))
    return () => {
      unsubscribeControl()
      unsubscribeStatus()
    }
  }, [user])

  useEffect(() => {
    if (!adminProfilesDb || !validManualSymbol) return
    return onValue(ref(adminProfilesDb, `manualSignals/${signalSymbolKey(manualSymbol)}`), (snapshot) => {
      const value = snapshot.val() as Record<string, Omit<ManualTrade, 'id'>> | null
      const trades = value
        ? Object.entries(value)
          .filter((entry): entry is [string, Omit<ManualTrade, 'id'>] => {
            const trade = entry[1]
            return Boolean(trade)
              && trade.source === 'manual'
              && typeof trade.entry_time === 'number'
              && typeof trade.entry === 'number'
              && typeof trade.stop === 'number'
              && typeof trade.target === 'number'
              && (trade.direction === 'buy' || trade.direction === 'sell')
              && typeof trade.symbol === 'string'
          })
          .map(([id, trade]) => ({ id, ...trade }))
          .sort((left, right) => right.entry_time - left.entry_time)
        : []
      setManualTrades(trades)
      setManualError('')
    }, () => {
      setManualTrades([])
      setManualError('Could not read manual trades. Check Firebase database rules.')
    })
  }, [manualSymbol, validManualSymbol])

  useEffect(() => {
    if (!adminProfilesDb) return
    return onValue(ref(adminProfilesDb, 'adminMessages'), (snapshot) => {
      const value = snapshot.val() as Record<string, unknown> | null
      const messages = value
        ? Object.entries(value)
          .filter((entry): entry is [string, Omit<AdminMessage, 'id'>] => isAdminMessage(entry[0], entry[1]))
          .map(([id, message]) => ({ id, ...message }))
          .sort((left, right) => right.createdAt - left.createdAt)
        : []
      setAdminMessages(messages)
      setMessageError('')
    }, () => {
      setAdminMessages([])
      setMessageError('Could not read admin messages. Check Firebase database rules.')
    })
  }, [])

  async function publishAdminMessageText(text: string, clearDraft: boolean) {
    if (!adminProfilesDb || !user) {
      setMessageError('Firebase or administrator access is unavailable.')
      return
    }
    if (!text) {
      setMessageError('Enter a message before publishing.')
      return
    }
    setMessageBusy(true)
    setMessageError('')
    setMessageNotice('')
    try {
      const messageRef = push(ref(adminProfilesDb, 'adminMessages'))
      if (!messageRef.key) throw new Error('Could not create a message ID.')
      const timestamp = Date.now()
      await update(ref(adminProfilesDb), {
        [`adminMessages/${messageRef.key}`]: { text, createdAt: timestamp, createdBy: user.uid },
        [`adminMessageNotificationQueue/${messageRef.key}`]: {
          message_id: messageRef.key,
          requestedAt: timestamp,
        },
      })
      if (clearDraft) setMessageDraft('')
      setMessageNotice('Message published; browser notifications are queued. Keep the MT5 API running.')
    } catch (reason) {
      setMessageError(reason instanceof Error ? reason.message : 'Could not publish the message.')
    } finally {
      setMessageBusy(false)
    }
  }

  async function publishAdminMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await publishAdminMessageText(messageDraft.trim(), true)
  }

  async function publishSelectedQuickAdminMessage() {
    const template = QUICK_ADMIN_MESSAGES.find((message) => message.id === selectedQuickMessageId)
    if (!template) {
      setMessageError('Choose a quick message first.')
      return
    }
    const text = [
      `සිංහල:\n${template.messages.si}`,
      `தமிழ்:\n${template.messages.ta}`,
      `English:\n${template.messages.en}`,
    ].join('\n\n')
    await publishAdminMessageText(text, false)
  }

  async function deleteAdminMessage(message: AdminMessage) {
    if (!adminProfilesDb) return
    if (!window.confirm('Delete this message from Firebase and the member website? This cannot be undone.')) return
    setDeletingMessageId(message.id)
    setMessageError('')
    setMessageNotice('')
    try {
      await update(ref(adminProfilesDb), {
        [`adminMessages/${message.id}`]: null,
        [`adminMessageNotificationQueue/${message.id}`]: null,
        [`adminMessageNotificationDispatch/ADMIN_MESSAGES/${message.id}`]: null,
      })
      setMessageNotice('Message and its Firebase notification records were deleted.')
    } catch (reason) {
      setMessageError(reason instanceof Error ? reason.message : 'Could not delete the message.')
    } finally {
      setDeletingMessageId('')
    }
  }

  async function publishManualTrade(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!adminProfilesDb || !user) {
      setManualError('Firebase is not configured for manual trades.')
      return
    }
    const form = event.currentTarget
    const formData = new FormData(form)
    const symbol = String(formData.get('symbol') ?? '').trim().toUpperCase()
    const entry = Number(formData.get('entry'))
    const stop = Number(formData.get('stop'))
    const target = Number(formData.get('target'))
    if (!SYMBOL_PATTERN.test(symbol)) {
      setManualError('Use a valid symbol with 2–20 letters, numbers, dots, underscores or hyphens.')
      return
    }
    if (![entry, stop, target].every((price) => Number.isFinite(price) && price > 0)) {
      setManualError('Entry, stop loss, and take profit must be positive prices.')
      return
    }
    if (manualDirection === 'buy' ? !(stop < entry && entry < target) : !(target < entry && entry < stop)) {
      setManualError(manualDirection === 'buy'
        ? 'For a BUY trade, set Stop Loss below Entry and Take Profit above Entry.'
        : 'For a SELL trade, set Take Profit below Entry and Stop Loss above Entry.')
      return
    }

    setManualBusy(true)
    setManualError('')
    setManualNotice('')
    let tradeId: string
    try {
      const tradeRef = push(ref(adminProfilesDb, `manualSignals/${signalSymbolKey(symbol)}`))
      if (!tradeRef.key) throw new Error('Could not create a manual trade ID.')
      tradeId = tradeRef.key
      await set(tradeRef, {
        direction: manualDirection,
        entry_time: Math.floor(Date.now() / 1000),
        entry,
        stop,
        target,
        symbol,
        source: 'manual',
        setup: 'Manual Trade',
        outcome: 'open',
        created_by: user.uid,
      })
    } catch (reason) {
      setManualError(reason instanceof Error ? reason.message : 'Could not publish the manual trade.')
      setManualBusy(false)
      return
    }

    setManualSymbol(symbol)
    form.reset()
    setManualDirection('buy')
    try {
      await set(ref(adminProfilesDb, `manualNotificationQueue/${tradeId}`), {
        symbol,
        trade_id: tradeId,
        requestedAt: Date.now(),
      })
      setManualNotice(`${manualDirection.toUpperCase()} ${symbol} manual trade published. Push notifications queued for the laptop relay.`)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Could not queue manual trade notifications.'
      setManualError(`Trade published, but notification queueing failed: ${message}`)
    } finally {
      setManualBusy(false)
    }
  }

  async function removeManualTrade(trade: ManualTrade) {
    if (!adminProfilesDb) return
    setRemovingTradeId(trade.id)
    setManualError('')
    setManualNotice('')
    try {
      await update(ref(adminProfilesDb), {
        [`manualNotificationQueue/${trade.id}`]: null,
        [`manualSignals/${signalSymbolKey(trade.symbol)}/${trade.id}`]: null,
      })
      setManualNotice(`${trade.symbol} manual trade removed; any queued notification was canceled.`)
    } catch (reason) {
      setManualError(reason instanceof Error ? reason.message : 'Could not remove the manual trade.')
    } finally {
      setRemovingTradeId('')
    }
  }

  async function requestRelayState(enabled: boolean) {
    if (!adminProfilesDb) {
      setRelayError('Firebase is not configured.')
      return
    }
    setRelayBusy(true)
    setRelayError('')
    setRelayNotice('')
    try {
      await set(ref(adminProfilesDb, 'relayControl/active'), {
        enabled,
        symbol: relaySymbol,
        requestedAt: Date.now(),
      })
      setRelayNotice(enabled
        ? 'Start requested. Keep the MT5 laptop and its local Admin page running.'
        : 'Stop requested.')
    } catch (reason) {
      setRelayError(reason instanceof Error ? reason.message : 'Could not update relay control.')
    } finally {
      setRelayBusy(false)
    }
  }

  useEffect(() => {
    if (!canRunRelay || !relayEnabled || !user || !adminProfilesDb) return
    let active = true
    let busy = false
    let lastMarketPublishedAt = 0
    let currentSignalCount = relaySignalCount.current
    const publishStatus = async (lastError = '') => {
      await set(ref(adminProfilesDb, 'relayStatus/active'), {
        running: true,
        updatedAt: Date.now(),
        signalCount: currentSignalCount,
        lastError,
      })
    }
    const relay = async () => {
      if (busy) return
      busy = true
      try {
        const token = await user.getIdToken()
        const response = await fetch(apiUrl(`/api/signals?symbol=${encodeURIComponent(relaySymbol)}`), { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
        if (!response.ok) throw new Error(`Signal API returned ${response.status}. Check the MT5 service.`)
        const result = await response.json() as { signals?: EngineSignal[] }
        const publishHeaders = new Headers({ 'Content-Type': 'application/json' })
        publishHeaders.set('Authorization', ['Bearer', token].join(' '))
        const publishResponse = await fetch(apiUrl('/api/signals/publish'), {
          method: 'POST',
          headers: publishHeaders,
          body: JSON.stringify({ symbol: relaySymbol, signals: result.signals ?? [] }),
        })
        if (!publishResponse.ok) throw new Error(`Signal publish API returned ${publishResponse.status}.`)
        const published = await publishResponse.json() as { count: number }
        if (active) {
          currentSignalCount = published.count
          relaySignalCount.current = published.count
          setSignalCount(published.count)
          setRelayUpdated(new Date().toLocaleTimeString())
          setRelayError('')
        }
        if (Date.now() - lastMarketPublishedAt >= 30_000) {
          const marketHeaders = new Headers({ 'Content-Type': 'application/json' })
          marketHeaders.set('Authorization', ['Bearer', token].join(' '))
          const marketResponse = await fetch(apiUrl('/api/market/publish'), {
            method: 'POST',
            headers: marketHeaders,
            body: JSON.stringify({ symbol: relaySymbol }),
          })
          if (!marketResponse.ok) throw new Error(`Chart publish API returned ${marketResponse.status}.`)
          const marketResult = await marketResponse.json() as { available?: boolean; detail?: string }
          if (active) setRelayNotice(marketResult.available === false ? marketResult.detail ?? 'Chart candles are not available.' : '')
          lastMarketPublishedAt = Date.now()
        }
        if (active) await publishStatus()
      } catch (reason) {
        if (active) {
          const message = reason instanceof Error ? reason.message : 'Could not relay engine signals.'
          setRelayError(message)
          try {
            await publishStatus(message)
            setRelayUpdated(new Date().toLocaleTimeString())
          } catch (statusReason) {
            setRelayError(statusReason instanceof Error ? statusReason.message : 'Could not publish relay status.')
          }
        }
      } finally {
        busy = false
      }
    }
    void relay()
    const interval = window.setInterval(() => void relay(), 5_000)
    return () => {
      active = false
      window.clearInterval(interval)
      void set(ref(adminProfilesDb, 'relayStatus/active'), {
        running: false,
        updatedAt: Date.now(),
        signalCount: currentSignalCount,
        lastError: '',
      }).catch((reason: unknown) => setRelayError(reason instanceof Error ? reason.message : 'Could not publish relay status.'))
    }
  }, [canRunRelay, relayEnabled, relaySymbol, user])

  useEffect(() => {
    if (!canRunRelay || !relayEnabled || !user || !adminProfilesDb) return
    let active = true
    let busy = false
    const retryAfter = new Map<string, number>()
    const processQueue = async () => {
      if (busy) return
      busy = true
      try {
        const snapshot = await get(ref(adminProfilesDb, 'manualNotificationQueue'))
        const queue = snapshot.val()
        if (!queue || typeof queue !== 'object' || Array.isArray(queue)) return
        const token = await user.getIdToken()
        for (const [requestId, value] of Object.entries(queue as Record<string, unknown>)) {
          if (!isManualNotificationRequest(requestId, value)) {
            retryAfter.set(requestId, Date.now() + 300_000)
            if (active) setManualQueueNotice('A manual notification request is invalid; check the Firebase queue.')
            continue
          }
          if (Date.now() < (retryAfter.get(requestId) ?? 0)) continue
          retryAfter.set(requestId, Date.now() + 30_000)
          try {
            const response = await fetch(apiUrl('/api/notifications/manual-trade'), {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ symbol: value.symbol, trade_id: value.trade_id }),
            })
            if (!response.ok) {
              if (response.status === 404 && isMissingManualTradeResponse(await response.json())) {
                await remove(ref(adminProfilesDb, `manualNotificationQueue/${requestId}`))
                retryAfter.delete(requestId)
                if (active) {
                  setManualQueueNotice('Manual trade no longer exists; its queued notification was cleared. Republish the trade if members should be notified.')
                }
                continue
              }
              throw new Error(`Notification API returned ${response.status}.`)
            }
            const result: unknown = await response.json()
            if (!isManualNotificationResult(result)) {
              throw new Error('Notification API returned an invalid response.')
            }
            if (result.push_pending || result.notifications.push_failed > 0 || result.notifications.email_failed > 0) {
              retryAfter.set(requestId, Date.now() + 300_000)
              if (active) setManualQueueNotice('Some manual trade notifications are pending; the laptop relay will retry.')
              continue
            }
            await remove(ref(adminProfilesDb, `manualNotificationQueue/${requestId}`))
            retryAfter.delete(requestId)
            if (active) {
              setManualQueueNotice(result.notifications.push_sent > 0
                ? `Manual trade push sent to ${result.notifications.push_sent} device(s).`
                : 'Manual trade notification processed; no member devices need a push.')
            }
          } catch (reason) {
            if (active) {
              const message = reason instanceof Error ? reason.message : 'Could not dispatch a queued manual notification.'
              setManualQueueNotice(`Manual notification is queued; relay retrying: ${message}`)
            }
          }
        }
      } catch (reason) {
        if (active) {
          const message = reason instanceof Error ? reason.message : 'Could not read the manual notification queue.'
          setManualQueueNotice(`Manual notification relay unavailable: ${message}`)
        }
      } finally {
        busy = false
      }
    }
    void processQueue()
    const interval = window.setInterval(() => void processQueue(), 5_000)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [canRunRelay, relayEnabled, user])

  return <div className="admin-shell"><header className="admin-topbar"><a className="brand" href={appPath('admin.html')} aria-label="NextGen Admin"><img className="brand-logo" src={appPath('nextgen-mark.svg')} alt="" /><span className="brand-name">NextGen</span><i /><small>ADMIN</small></a><div className="admin-user"><span>{adminEmail}</span><button className="icon-control" type="button" aria-label="Sign out" title="Sign out" onClick={() => void logout()}><LogOut size={16} /></button></div></header>
    <nav className="admin-menu-bar" aria-label="Admin sections">
      <a href="#admin-home">Home</a>
      <a href="#admin-users">User Management</a>
      <a href="#admin-signals">Signals</a>
      <a href="#admin-messages">Messages</a>
    </nav>
    <main className="admin-content"><div className="admin-heading" id="admin-home"><div><span className="eyebrow">OPERATIONS / ACCESS CONTROL</span><h1>Admin desk</h1><p>Review member requests and keep the market signal feed connected.</p></div><a className="secondary-button" href={appPath()}>Open user site</a></div>
      <div className="admin-metrics"><div className="admin-metric"><span>REGISTERED MEMBERS</span><strong>{users.length}</strong></div><div className="admin-metric"><span>WAITING FOR REVIEW</span><strong>{pendingCount}</strong></div><div className="admin-metric"><span>ACTIVE ACCESS</span><strong>{approvedCount}</strong></div><div className="admin-metric trial-metric"><span>7-DAY TRIALS</span><strong>{trialCount}</strong></div></div>
      <div className="admin-grid"><section className="admin-panel" id="admin-users"><div className="admin-panel-heading"><div><span className="eyebrow">MEMBERS</span><h2>User access</h2></div><div className="admin-member-tools"><input className="admin-filter" aria-label="Search users" placeholder="Search name, email or phone" value={search} onChange={(event) => setSearch(event.target.value)} /><button type="button" className="download-users-button" onClick={downloadUsersCsv}>Download CSV</button></div></div>{error && <div className="admin-error" role="alert">{error}</div>}{notice && <div className="admin-success" role="status">{notice}</div>}<div className="user-list"><div className="user-row header"><span>MEMBER</span><span>CONTACT</span><span>NIC</span><span>SUBSCRIPTION</span><span>ACTIONS</span></div>{filteredUsers.length ? filteredUsers.map((item) => <UserRow key={item.uid} item={item} busy={workingUid === item.uid || deletingUid === item.uid} protectedUser={adminUids.has(item.uid)} onApprove={(plan) => void setAccess(item, 'approved', plan)} onRevoke={() => void setAccess(item, 'disabled')} onDelete={() => void deleteUserProfile(item)} />) : <div className="list-empty">{users.length ? 'No matching members.' : 'No user registrations yet.'}</div>}</div></section>
        <aside className="admin-panel" id="admin-signals"><div className="admin-panel-heading"><div><span className="eyebrow">MT5 Â· PYTHON ENGINE</span><h2>Signal relay</h2></div><Radio size={16} color="#63736a" /></div><div className="relay-body"><div className={`relay-status ${relayIsActive ? 'running' : ''}`}><i />{relayIsActive ? 'Relay is polling every 5 seconds' : relayEnabled ? 'Start requested · waiting for laptop relay' : 'Relay is stopped'}</div><label className="field-label" htmlFor="relay-symbol" style={{ display: 'block', marginTop: 16, color: '#78827c', fontSize: 9 }}>MT5 SYMBOL</label><div className="symbol-picker" style={{ marginTop: 6, width: '100%' }}><input id="relay-symbol" value={relaySymbol} disabled={relayEnabled || relayBusy} onChange={(event) => setRelaySymbol(event.target.value.toUpperCase())} aria-label="Relay symbol" /><button type="button" title="Reset symbol" aria-label="Reset symbol" disabled={relayEnabled || relayBusy} onClick={() => setRelaySymbol('GOLD')}><RefreshCw size={13} /></button></div><button className={`relay-button ${relayEnabled ? 'stop' : ''}`} type="button" disabled={!validRelaySymbol || !adminUids.size || relayBusy} onClick={() => void requestRelayState(!relayEnabled)}>{relayBusy ? 'Updating relay…' : relayEnabled ? 'Stop relay' : 'Start signal relay'}</button>{!canRunRelay && <small className="password-message">Keep the MT5 laptop and its local Admin page open so it can receive this request.</small>}{!validRelaySymbol && <small className="password-message">Use 2–20 letters, numbers, dots, underscores, hyphens or #.</small>}{relayError && <div className="admin-error" role="alert">{relayError}</div>}{relayNotice && <div className="admin-warning" role="status">{relayNotice}</div>}{manualQueueNotice && <div className="admin-warning" role="status">{manualQueueNotice}</div>}<div className="relay-meta"><span>LAST CHECK <strong>{relayUpdated}</strong></span><span>PUBLISHED SIGNALS <strong>{signalCount}</strong></span></div><p className="relay-note">The laptop relay reads manual notification requests from Firebase, then sends them through its local API. Keep this page open while the relay is active; the MT5 API is never exposed to the internet.</p></div></aside></div>
      <section className="admin-panel manual-admin-panel">
        <div className="admin-panel-heading"><div><span className="eyebrow">ADMIN-ONLY PUBLISHING</span><h2>Manual trade</h2></div><span className="manual-badge">MANUAL</span></div>
        <form className="manual-form" onSubmit={(event) => void publishManualTrade(event)}>
          <label>SYMBOL<input name="symbol" value={manualSymbol} onChange={(event) => setManualSymbol(event.target.value.toUpperCase())} maxLength={20} required /></label>
          <label>DIRECTION<select value={manualDirection} onChange={(event) => setManualDirection(event.target.value as 'buy' | 'sell')}><option value="buy">BUY</option><option value="sell">SELL</option></select></label>
          <label>ENTRY<input name="entry" type="number" min="0" step="any" required /></label>
          <label>STOP LOSS<input name="stop" type="number" min="0" step="any" required /></label>
          <label>TAKE PROFIT<input name="target" type="number" min="0" step="any" required /></label>
          <button className="relay-button manual-publish-button" type="submit" disabled={manualBusy || !validManualSymbol}>{manualBusy ? 'Publishing…' : 'Publish manual trade'}</button>
        </form>
        <p className="manual-help">BUY: Stop Loss &lt; Entry &lt; Take Profit. SELL: Take Profit &lt; Entry &lt; Stop Loss.</p>
        {manualError && <div className="admin-error" role="alert">{manualError}</div>}
        {manualNotice && <div className="admin-success" role="status">{manualNotice}</div>}
        <div className="manual-admin-list">
          <div className="manual-admin-list-heading"><strong>{manualSymbol} manual trades</strong><span>{manualTrades.length} published</span></div>
          {visibleManualTrades.length ? visibleManualTrades.map((trade) => <div className="manual-admin-row" key={trade.id}>
            <ManualLevels trade={trade} />
            <button type="button" className="manual-remove-button" disabled={removingTradeId === trade.id} onClick={() => void removeManualTrade(trade)}>{removingTradeId === trade.id ? 'Removing…' : 'Remove'}</button>
          </div>) : <div className="list-empty">No manual trades for this symbol.</div>}
        </div>
      </section>
      <section className="admin-panel admin-messages-panel" id="admin-messages">
        <div className="admin-panel-heading"><div><span className="eyebrow">MEMBER WEBSITE</span><h2>Admin messages</h2></div><span className="manual-badge">ADMIN ONLY</span></div>
        <div className="quick-admin-messages">
          <div className="quick-admin-messages-heading"><strong>Quick message</strong><span>One send publishes Sinhala, Tamil and English together</span></div>
          <div className="quick-admin-message-controls">
            <label htmlFor="quick-admin-message">SELECT MESSAGE</label>
            <div className="quick-admin-message-send-row">
              <select id="quick-admin-message" value={selectedQuickMessageId} onChange={(event) => setSelectedQuickMessageId(event.target.value)} disabled={messageBusy}>
                <option value="">Choose a message…</option>
                {QUICK_ADMIN_MESSAGES.map((template) => <option value={template.id} key={template.id}>{template.title}</option>)}
              </select>
              <button className="relay-button" type="button" disabled={messageBusy || !selectedQuickMessageId} onClick={() => void publishSelectedQuickAdminMessage()}>{messageBusy ? 'Sending…' : 'Send in all 3 languages'}</button>
            </div>
          </div>
          {selectedQuickMessage && <div className="quick-admin-message-preview">
            <p><strong>සිංහල</strong>{selectedQuickMessage.messages.si}</p>
            <p><strong>தமிழ்</strong>{selectedQuickMessage.messages.ta}</p>
            <p><strong>English</strong>{selectedQuickMessage.messages.en}</p>
          </div>}
        </div>
        <form className="admin-message-form" onSubmit={(event) => void publishAdminMessage(event)}>
          <label htmlFor="admin-message-draft">MESSAGE FOR MEMBERS</label>
          <textarea id="admin-message-draft" value={messageDraft} onChange={(event) => setMessageDraft(event.target.value)} maxLength={1000} rows={4} placeholder="Write an announcement for members…" required />
          <div className="admin-message-form-footer"><small>{messageDraft.length}/1000 · Members must enable browser notifications to receive alerts.</small><button className="relay-button" type="submit" disabled={messageBusy || !messageDraft.trim()}>{messageBusy ? 'Publishing…' : 'Publish message'}</button></div>
        </form>
        {messageError && <div className="admin-error" role="alert">{messageError}</div>}
        {messageNotice && <div className="admin-success" role="status">{messageNotice}</div>}
        <div className="admin-message-list">
          <div className="admin-message-list-heading"><strong>Published messages</strong><span>{adminMessages.length} total</span></div>
          {adminMessages.length
            ? adminMessages.map((message) => <article className="admin-message-row" key={message.id}>
              <div><time dateTime={new Date(message.createdAt).toISOString()}>{new Date(message.createdAt).toLocaleString()}</time><p>{message.text}</p></div>
              <button type="button" className="manual-remove-button" disabled={deletingMessageId === message.id} onClick={() => void deleteAdminMessage(message)}>{deletingMessageId === message.id ? 'Deleting…' : 'Delete'}</button>
            </article>)
            : <div className="list-empty">No messages have been published.</div>}
        </div>
      </section>
      <div className="desk-disclaimer"><ShieldCheck size={14} /><span>Admin identity is checked against the configured UID; database rules must use the same UID. Never expose a Firebase service-account key in this website.</span></div>
    </main>
  </div>
}

function ManualLevels({ trade }: { trade: ManualTrade }) {
  return <div className="manual-admin-levels">
    <span className={`user-status ${trade.direction === 'buy' ? 'approved' : 'disabled'}`}>{trade.direction.toUpperCase()}</span>
    <span>Entry <strong>{trade.entry}</strong></span>
    <span>SL <strong>{trade.stop}</strong></span>
    <span>TP <strong>{trade.target}</strong></span>
  </div>
}

function UserRow({ item, busy, protectedUser, onApprove, onRevoke, onDelete }: { item: ManagedUser; busy: boolean; protectedUser: boolean; onApprove: (plan: SubscriptionPlan) => void; onRevoke: () => void; onDelete: () => void }) {
  const [plan, setPlan] = useState<SubscriptionPlan>(item.subscriptionPlan ?? 'month1')
  const expiresLabel = typeof item.subscriptionExpiresAt === 'number'
    ? new Intl.DateTimeFormat('en-LK', { timeZone: 'Asia/Colombo', year: 'numeric', month: 'short', day: 'numeric' }).format(item.subscriptionExpiresAt)
    : item.subscriptionPlan === 'unlimited'
      ? 'No expiry'
      : 'Not set'
  const expired = typeof item.subscriptionExpiresAt === 'number' && item.subscriptionExpiresAt <= Date.now()
  const trial = item.subscriptionPlan === 'trial7'
  return <div className={`user-row${trial ? ' trial-user' : ''}${expired ? ' expired-user' : ''}`}>
    <div className="user-cell"><strong>{item.fullName || 'Unnamed account'}</strong><small>{item.email}</small></div>
    <div className="user-cell"><strong>{item.phone || '—'}</strong><small>Registered member</small></div>
    <div className="user-cell"><strong>{maskNic(item.nic || '')}</strong></div>
    <div className="subscription-cell">
      <span className={`subscription-plan ${trial ? 'trial' : item.subscriptionPlan ?? 'legacy'}`}>{subscriptionLabel(item.subscriptionPlan)}</span>
      {item.status === 'approved' && <small>{expired ? 'Expired' : `Expires ${expiresLabel}`}</small>}
    </div>
    <div className="row-actions">
      <select className="subscription-plan-select" aria-label={`Subscription for ${item.fullName}`} value={plan} disabled={busy} onChange={(event) => setPlan(event.target.value as SubscriptionPlan)}>
        {SUBSCRIPTION_PLANS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
      {item.status === 'approved'
        ? <><button type="button" disabled={busy} onClick={() => onApprove(plan)}><UserCheck size={12} /> Renew</button><button className="deny" type="button" disabled={busy} onClick={onRevoke}><UserX size={12} /> Revoke</button></>
        : <><button type="button" disabled={busy} onClick={() => onApprove(plan)}><UserCheck size={12} /> Approve</button>{item.status !== 'denied' && <button className="deny" type="button" disabled={busy} onClick={onRevoke}><UserX size={12} /> Deny</button>}</>}
      <button className="delete-profile" type="button" aria-label={`Delete ${item.fullName || 'user'} profile`} title={protectedUser ? 'Administrator profiles cannot be deleted here' : 'Delete user profile'} disabled={busy || protectedUser} onClick={onDelete}><Trash2 size={12} /></button>
    </div>
  </div>
}

function Brand() {
  return <a className="brand" href={appPath('admin.html')} aria-label="NextGen"><img className="brand-logo" src={appPath('nextgen-mark.svg')} alt="" /><span className="brand-name">NextGen</span></a>
}

function maskNic(nic: string) {
  return nic.length > 4 ? `${'â€¢'.repeat(nic.length - 4)}${nic.slice(-4)}` : nic || 'â€”'
}

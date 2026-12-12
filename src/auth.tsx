import { useEffect, useState, type ReactNode } from 'react'
import {
  EmailAuthProvider,
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  reauthenticateWithCredential,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  type User,
} from 'firebase/auth'
import { onValue, ref, runTransaction, serverTimestamp, set, type Unsubscribe } from 'firebase/database'
import { adminAuth, adminProfilesDb, adminUids, auth, firebaseReady, profilesDb } from './firebase'
import { AuthContext, type AuthContextValue, type UserProfile } from './auth-context'

const activeSessionIdStorageKey = 'nextgen-active-session-id'
const pendingSessionLoginStorageKey = 'nextgen-pending-session-login'

function createSessionId() {
  const randomBytes = window.crypto.getRandomValues(new Uint8Array(32))
  return Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function getStoredSessionId() {
  const storedId = window.localStorage.getItem(activeSessionIdStorageKey)
  if (storedId && /^[a-f0-9]{64}$/.test(storedId)) return storedId

  const sessionId = createSessionId()
  window.localStorage.setItem(activeSessionIdStorageKey, sessionId)
  return sessionId
}

export function AuthProvider({ children, session = 'user' }: { children: ReactNode; session?: 'user' | 'admin' }) {
  const activeAuth = session === 'admin' ? adminAuth : auth
  const activeProfilesDb = session === 'admin' ? adminProfilesDb : profilesDb
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [loading, setLoading] = useState(firebaseReady)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!activeAuth || !activeProfilesDb) {
      return
    }
    let profileUnsubscribe: Unsubscribe | undefined
    let sessionUnsubscribe: Unsubscribe | undefined
    let unsubscribe: Unsubscribe | undefined
    let disposed = false
    let authRevision = 0
    const watchAuth = () => {
      unsubscribe = onAuthStateChanged(activeAuth, (nextUser) => {
        const revision = ++authRevision
        profileUnsubscribe?.()
        sessionUnsubscribe?.()
        profileUnsubscribe = undefined
        sessionUnsubscribe = undefined
        setUser(nextUser)
        setProfile(null)
        if (!nextUser) {
          setLoading(false)
          return
        }

        setError('')
        setLoading(true)
        let profileReady = false
        let sessionReady = session === 'admin'
        let sessionClaimStarted = false
        let sessionRevoked = false
        const updateLoading = () => {
          if (!disposed && authRevision === revision) setLoading(sessionRevoked || !(profileReady && sessionReady))
        }
        const endSession = (message: string) => {
          if (disposed || authRevision !== revision || sessionRevoked) return
          sessionRevoked = true
          setError(message)
          setProfile(null)
          setLoading(true)
          void signOut(activeAuth).catch(() => {
            if (disposed || authRevision !== revision) return
            setUser(null)
            setProfile(null)
            setLoading(false)
            setError(`${message} Close this app and sign in again.`)
          })
        }
        const claimSession = async () => {
          const sessionId = getStoredSessionId()
          const canReplaceSession = window.localStorage.getItem(pendingSessionLoginStorageKey) === sessionId
          const activeSessionRef = ref(activeProfilesDb, `users/${nextUser.uid}/activeSession`)
          let result
          try {
            result = await runTransaction(activeSessionRef, (current) => {
              if (current?.id === sessionId) return current
              if (current && !canReplaceSession) return
              return { id: sessionId, updatedAt: Date.now() }
            })
          } finally {
            if (canReplaceSession && window.localStorage.getItem(pendingSessionLoginStorageKey) === sessionId) {
              window.localStorage.removeItem(pendingSessionLoginStorageKey)
            }
          }
          if (disposed || authRevision !== revision) return
          if (!result.committed) {
            endSession('Your account is active on another device. Sign in here to move the session to this device.')
            return
          }
          if (result.snapshot.child('id').val() !== sessionId) {
            throw new Error('The active session could not be confirmed.')
          }
          sessionUnsubscribe = onValue(activeSessionRef, (snapshot) => {
            if (disposed || authRevision !== revision) return
            if (snapshot.child('id').val() !== getStoredSessionId()) {
              endSession('Your account was signed in on another device. This device has been signed out.')
              return
            }
            sessionReady = true
            updateLoading()
          }, () => {
            endSession('Could not verify your active login session. Please sign in again.')
          })
        }

        profileUnsubscribe = onValue(ref(activeProfilesDb, `users/${nextUser.uid}`), (snapshot) => {
          if (disposed || authRevision !== revision || sessionRevoked) return
          profileReady = true
          const nextProfile = snapshot.exists() ? snapshot.val() as UserProfile : null
          if (
            session === 'user'
            && nextProfile?.status === 'approved'
            && typeof nextProfile.subscriptionExpiresAt === 'number'
            && nextProfile.subscriptionExpiresAt <= Date.now()
          ) {
            endSession('Your subscription period has ended. Contact the administrator to renew your access.')
            return
          }
          setProfile(nextProfile)
          if (session === 'user' && snapshot.exists() && !sessionClaimStarted) {
            sessionClaimStarted = true
            void claimSession().catch(() => {
              endSession('Could not secure this login. The Firebase database session rules may need to be updated.')
            })
            return
          }
          if (session === 'user' && !snapshot.exists()) sessionReady = true
          updateLoading()
        }, () => {
          if (disposed || authRevision !== revision) return
          setError('Could not load your account details. Check the Firebase database rules.')
          setLoading(false)
        })
      })
    }
    if (session === 'admin') {
      void setPersistence(activeAuth, browserSessionPersistence)
        .then(() => { if (!disposed) watchAuth() })
        .catch(() => {
          setError('Could not start the administrator sign-in session.')
          setLoading(false)
        })
    } else {
      watchAuth()
    }
    return () => {
      disposed = true
      authRevision += 1
      unsubscribe?.()
      profileUnsubscribe?.()
      sessionUnsubscribe?.()
    }
  }, [activeAuth, activeProfilesDb, session])

  const value: AuthContextValue = {
    user,
    profile,
    loading,
    error,
    isAdmin: Boolean(user && adminUids.has(user.uid)),
    login: async (email, password) => {
      if (!activeAuth) throw new Error('Firebase is not configured.')
      const previousSessionId = session === 'user' ? window.localStorage.getItem(activeSessionIdStorageKey) : null
      const sessionId = session === 'user' ? createSessionId() : null
      if (sessionId) {
        window.localStorage.setItem(activeSessionIdStorageKey, sessionId)
        window.localStorage.setItem(pendingSessionLoginStorageKey, sessionId)
      }
      try {
        await signInWithEmailAndPassword(activeAuth, email.trim(), password)
      } catch (reason) {
        if (sessionId && window.localStorage.getItem(pendingSessionLoginStorageKey) === sessionId) {
          window.localStorage.removeItem(pendingSessionLoginStorageKey)
        }
        if (sessionId && window.localStorage.getItem(activeSessionIdStorageKey) === sessionId) {
          if (previousSessionId) window.localStorage.setItem(activeSessionIdStorageKey, previousSessionId)
          else window.localStorage.removeItem(activeSessionIdStorageKey)
        }
        throw reason
      }
    },
    resetPassword: async (email) => {
      if (!activeAuth) throw new Error('Firebase is not configured.')
      await sendPasswordResetEmail(activeAuth, email.trim())
    },
    register: async (details, password) => {
      if (!activeAuth || !activeProfilesDb) throw new Error('Firebase is not configured.')
      const credential = await createUserWithEmailAndPassword(activeAuth, details.email.trim(), password)
      await updateProfile(credential.user, { displayName: details.fullName.trim() })
      await set(ref(activeProfilesDb, `users/${credential.user.uid}`), {
        ...details,
        uid: credential.user.uid,
        fullName: details.fullName.trim(),
        email: details.email.trim(),
        nic: details.nic.trim().toUpperCase(),
        status: 'pending',
        createdAt: serverTimestamp(),
      })
      await signOut(activeAuth)
    },
    logout: async () => {
      if (activeAuth) await signOut(activeAuth)
    },
    changePassword: async (currentPassword, newPassword) => {
      if (!user?.email) throw new Error('Sign in with an email account before changing your password.')
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, currentPassword))
      await updatePassword(user, newPassword)
    },
    clearError: () => setError(''),
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

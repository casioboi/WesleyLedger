import {
  BrowserRouter,
  HashRouter,
  Navigate,
  Route,
  Routes,
} from 'react-router-dom'
import { AuthProvider } from './context/AuthProvider'
import { ChurchProfileProvider } from './context/ChurchProfileProvider'
import { ToastProvider } from './context/ToastContext'
import { GriEligibilityProvider } from './gri/GriEligibilityProvider'
import { LedgerProvider } from './ledger/LedgerProvider'
import { ThemeProvider } from './theme/ThemeProvider'
import { AppShell } from './layout/AppShell'
import { ChurchProfileSetupPage } from './pages/ChurchProfileSetupPage'
import { DashboardPage } from './pages/DashboardPage'
import { EntriesPage } from './pages/EntriesPage'
import { ArchivePage } from './pages/ArchivePage'
import { LedgerPage } from './pages/LedgerPage'
import { LedgerReviewPage } from './pages/LedgerReviewPage'
import { ReportsPage } from './pages/ReportsPage'
import { SettingsPage } from './pages/SettingsPage'
import { SplashScreen } from './pages/SplashScreen'
import { AuthPage } from './pages/AuthPage'
import { ManageCategoriesPage } from './pages/ManageCategoriesPage'
import { DevConsolePage } from './pages/DevConsolePage'
import { PortalChoicePage } from './pages/PortalChoicePage'
import { RequireAuth } from './routes/RequireAuth'
import { RequireProfile } from './routes/RequireProfile'
import { RequireSubscription } from './routes/RequireSubscription'
import { LedgerCloudSync } from './sync/LedgerCloudSync'

const Router = import.meta.env.VITE_HASH_ROUTING === '1' ? HashRouter : BrowserRouter

export default function App() {
  return (
    <Router>
      <ThemeProvider>
        <ToastProvider>
        <ChurchProfileProvider>
        <GriEligibilityProvider>
        <AuthProvider>
        <LedgerProvider>
        <LedgerCloudSync />
        <Routes>
          <Route path="/" element={<SplashScreen />} />
          <Route path="/auth" element={<AuthPage />} />
          <Route element={<RequireAuth />}>
            <Route path="/setup" element={<ChurchProfileSetupPage />} />
            <Route path="/portal-choice" element={<PortalChoicePage />} />
          </Route>
          <Route path="/admin" element={<RequireAuth />}>
            <Route index element={<DevConsolePage />} />
          </Route>
          <Route element={<RequireAuth />}>
            <Route element={<RequireProfile />}>
              <Route path="/app" element={
                <RequireSubscription>
                  <AppShell />
                </RequireSubscription>
              }>
                <Route index element={<DashboardPage />} />
                <Route path="ledger" element={<LedgerPage />} />
                <Route path="ledger/review" element={<LedgerReviewPage />} />
                <Route path="entries" element={<EntriesPage />} />
                <Route path="archive" element={<ArchivePage />} />
                <Route path="reports" element={<ReportsPage />} />
                <Route path="settings" element={<SettingsPage />} />
                <Route path="settings/categories" element={<ManageCategoriesPage />} />
              </Route>
            </Route>
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </LedgerProvider>
        </AuthProvider>
        </GriEligibilityProvider>
        </ChurchProfileProvider>
        </ToastProvider>
      </ThemeProvider>
    </Router>
  )
}

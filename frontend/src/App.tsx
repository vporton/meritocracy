import { BrowserRouter, StaticRouter, Routes, Route, Navigate, Link } from 'react-router-dom'
import { HelmetProvider } from "react-helmet-async";
import { WagmiProvider } from './lib/retiredWallet'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AuthProvider } from './contexts/AuthContext'
import Navigation from './components/Navigation'
import Home from './pages/Home'
import UsersDirectory from './pages/UsersDirectory'
import Logs from './pages/Logs'
import ConnectForm from './components/ConnectForm'
import VerifyEmail from './pages/VerifyEmail'
import Admin from './pages/Admin'
import BanVoting from './pages/BanVoting'
import BanVotingTimingPlan from './pages/BanVotingTimingPlan'
import DefensePanel from './pages/DefensePanel'
import UserAuditLog from './pages/UserAuditLog'
import UserAuditLogsDirectory from './pages/UserAuditLogsDirectory'
import Treasury from './pages/Treasury'
import SocialShareButtons from './components/SocialShareButtons'
import type { PrerenderData } from './prerenderData'
import './App.css'

type AppProps = {
  location?: string
  helmetContext?: Record<string, unknown>
  initialData?: PrerenderData
}

function App({ location, helmetContext, initialData }: AppProps) {
  const testVar = import.meta.env.VITE_TEST_INSTANCE;
  const isTest = testVar === 'true';
  const queryClient = new QueryClient()
  const content = (
    <div className="App">
      <header>
        {isTest && <p style={{color: 'red'}}>This is a test installation.</p>}
        <Navigation />
      </header>
      <div className="page-container">
        <main>
          <Routes>
            <Route path="/" element={<Home initialWorldGdp={initialData?.worldGdp} />} />
            <Route path="/logs" element={<Logs />} />
            <Route path="/users" element={<UsersDirectory />} />
            <Route path="/logs/:userId" element={<UserAuditLog />} />
            <Route path="/user-audit-logs" element={<UserAuditLogsDirectory />} />
            <Route path="/audit-log" element={<UserAuditLog />} />
            <Route path="/connect" element={<ConnectForm />} />
            <Route path="/verify-email" element={<VerifyEmail />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/ban-voting" element={<BanVoting />} />
            <Route path="/ban-voting/timing-plan" element={<BanVotingTimingPlan />} />
            <Route path="/timing-plan" element={<BanVotingTimingPlan />} />
            <Route path="/defense-panel" element={<DefensePanel />} />
            <Route path="/treasury" element={<Treasury initialStatus={initialData?.treasury} />} />
            {/* Redirect old login route to new connect route */}
            <Route path="/login" element={<Navigate to="/connect" replace />} />
          </Routes>
        </main>
        <footer className="site-footer">
          <div className="footer-content" data-nosnippet="data-nosnippet">
            <div className="footer-identity">
              <Link to="/" className="footer-brand" aria-label="SciWard home">
                <img
                  src="/ward.png"
                  className="footer-logo"
                  width="36"
                  height="36"
                  alt=""
                />
                <span>SciWard</span>
              </Link>
              <p>SciWard funds scientists and open-source developers through transparent AI-assisted governance.</p>
            </div>

            <nav className="footer-links" aria-label="Footer">
              <section className="footer-link-group" aria-labelledby="footer-product">
                <h2 id="footer-product">Product</h2>
                <Link to="/">Home</Link>
                <Link to="/connect">Connect Accounts</Link>
                <a href="/salary-calculator">Salary Calculator</a>
                <Link to="/treasury">Treasury</Link>
                <Link to="/logs">Audit Logs</Link>
              </section>
              <section className="footer-link-group" aria-labelledby="footer-support">
                <h2 id="footer-support">Support</h2>
                <a href="https://science-dao.org/meritocracy-help/">Help</a>
                <a href="https://science-dao.org/donation/">Donate</a>
                <a href="https://science-dao.org/contact/">Contact</a>
                <a href="https://github.com/vporton/meritocracy/issues/new" target="_blank" rel="noopener noreferrer">Report a bug</a>
              </section>
              <section className="footer-link-group" aria-labelledby="footer-legal">
                <h2 id="footer-legal">Legal</h2>
                <a href="https://science-dao.org/terms-of-use/">Terms of Use</a>
                <a href="https://science-dao.org/privacy-policy/">Privacy Policy</a>
                <a href="/sitemap.xml">Sitemap</a>
              </section>
              <section className="footer-link-group" aria-labelledby="footer-community">
                <h2 id="footer-community">Community</h2>
                <a href="https://science-dao.org/meritocracy/">Science DAO</a>
                <a
                  href="https://github.com/vporton/meritocracy"
                  className="footer-github-link"
                  aria-label="SciWard on GitHub"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <img src="/github-mark.svg" alt="" width="20" height="20" aria-hidden="true" />
                  <span>GitHub</span>
                </a>
              </section>
            </nav>
          </div>
          <SocialShareButtons
            title="SciWard"
            text="SciWard funds scientists and open-source developers through transparent AI-assisted governance."
          />
          <p className="footer-copyright">© {new Date().getFullYear()} Science DAO. All rights reserved.</p>
        </footer>
      </div>
    </div>
  )

  return (
    <HelmetProvider context={helmetContext}>
      <WagmiProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            {location
              ? <StaticRouter location={location}>{content}</StaticRouter>
              : <BrowserRouter>{content}</BrowserRouter>}
          </AuthProvider>
        </QueryClientProvider>
      </WagmiProvider>
    </HelmetProvider>
  )
}

export default App

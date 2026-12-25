import React, { useEffect, useState } from 'react';
import { Helmet } from 'react-helmet-async';
import { adminApi, type SalaryXStatus } from '../services/api';
import './Admin.css';

type WeeklyCronStatus = {
    running: boolean;
    schedule: string;
    nextRun?: string | null;
};

type AdminStatus = {
    gasDistributionEnabled: boolean;
    cronStatus: WeeklyCronStatus;
    salaryX: SalaryXStatus;
};

const Admin: React.FC = () => {
    const [password, setPassword] = useState('');
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [status, setStatus] = useState<AdminStatus | null>(null);
    const [loading, setLoading] = useState(false);
    const [message, setMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);
    const [triggering, setTriggering] = useState(false);
    const [reassessing, setReassessing] = useState(false);

    const [connectingX, setConnectingX] = useState(false);
    const [xError, setXError] = useState('');

    useEffect(() => {
        const url = new URL(window.location.href);
        const outcome = url.searchParams.get('xSetup');
        if (!outcome) return;
        const messages = new Map([
            ['connected', '@SalariesScience connected. Sign in to view the connection.'],
            ['wrongAccount', 'Sign in to X as @SalariesScience and try again.'],
            ['denied', 'X authorization was cancelled.'],
            ['invalid', 'The X connection request expired. Start a new connection from Admin.'],
            ['failed', 'X authorization failed. Check the callback URL and app permissions, then try again.'],
        ]);
        setMessage({ text: messages.get(outcome) ?? 'Could not connect the X account.', type: outcome === 'connected' ? 'success' : 'error' });
        url.searchParams.delete('xSetup');
        window.history.replaceState(window.history.state, '', url);
    }, []);

    const connectX = async () => {
        setConnectingX(true);
        setXError('');
        try {
            const { data } = await adminApi.startSalaryXConnection(password);
            window.location.assign(data.authorizeUrl);
        } catch {
            setXError('Could not start X authorization. Check the app configuration and try again.');
            setConnectingX(false);
        }
    };

    const checkStatus = async () => {
        setLoading(true);
        try {
            const response = await adminApi.getStatus(password);
            setStatus(response.data);
            setIsAuthenticated(true);
        } catch (error) {
            setIsAuthenticated(false);
            setMessage({ text: 'Invalid password or connection error', type: 'error' });
        } finally {
            setLoading(false);
        }
    };

    const handleLogin = (e: React.FormEvent) => {
        e.preventDefault();
        checkStatus();
    };

    const toggleDistribution = async () => {
        if (!status) return;
        setLoading(true);
        try {
            const newStatus = !status.gasDistributionEnabled;
            const response = await adminApi.toggleDistribution(password, newStatus);
            setStatus(prev => prev ? { ...prev, gasDistributionEnabled: response.data.enabled } : null);
            setMessage({ text: response.data.message, type: 'success' });
        } catch (error) {
            setMessage({ text: 'Failed to update distribution status', type: 'error' });
        } finally {
            setLoading(false);
        }
    };

    const triggerDistribution = async () => {
        setTriggering(true);
        setMessage(null);
        try {
            const response = await adminApi.triggerDistribution(password);
            setMessage({ text: response.data.message, type: 'success' });
            // Refresh status after distribution
            checkStatus();
        } catch (error: any) {
            setMessage({
                text: `Failed: ${error.response?.data?.error || error.message || 'Unknown error'}`,
                type: 'error'
            });
        } finally {
            setTriggering(false);
        }
    };

    const triggerReWorthAssessment = async () => {
        setReassessing(true);
        setMessage(null);
        try {
            const response = await adminApi.triggerReWorthAssessment(password);
            const { successful = 0, failed = 0, eligibleUsers = 0, withoutRecommendation = 0, pending = 0 } =
                response.data.result ?? {};
            setMessage({
                text: response.data.message + '. Eligible: ' + eligibleUsers + ', applied: ' + successful +
                    ', without a recommendation: ' + withoutRecommendation + ', pending: ' + pending + ', failed: ' + failed + '.',
                type: failed ? 'error' : 'success'
            });
            checkStatus();
        } catch (error: any) {
            setMessage({
                text: `Failed: ${error.response?.data?.error || error.message || 'Unknown error'}`,
                type: 'error'
            });
        } finally {
            setReassessing(false);
        }
    };

    const logout = () => {
        setIsAuthenticated(false);
        setPassword('');
        setStatus(null);
    };

    if (!isAuthenticated) {
        return (
            <div className="admin-container">
                <Helmet>
                    <title>Admin Login - SciWard</title>
                </Helmet>
                <div className="admin-card login-card">
                    <h1>Admin Access</h1>
                    <form onSubmit={handleLogin}>
                        <div className="form-group">
                            <label htmlFor="password">Administrator Password</label>
                            <input
                                type="password"
                                id="password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                placeholder="Enter password..."
                                required
                            />
                        </div>
                        <button type="submit" className="login-button" disabled={loading}>
                            {loading ? 'Authenticating...' : 'Access Dashboard'}
                        </button>
                    </form>
                    {message && <div className={`message ${message.type}`}>{message.text}</div>}
                </div>
            </div>
        );
    }

    return (
        <div className="admin-container">
            <Helmet>
                <title>Admin Dashboard - SciWard</title>
            </Helmet>
            <div className="admin-header">
                <h1>Admin Dashboard</h1>
                <button className="logout-button" onClick={logout}>Logout</button>
            </div>

            <div className="admin-grid">
                <div className="admin-card status-card">
                    <h2>Crypto Distribution Status</h2>
                    <div className="status-info">
                        <div className="status-item">
                            <span className="label">System State:</span>
                            <span className={`value ${status?.gasDistributionEnabled ? 'enabled' : 'disabled'}`}>
                                {status?.gasDistributionEnabled ? 'ACTIVE' : 'DISABLED'}
                            </span>
                        </div>
                        <div className="status-item">
                            <span className="label">Next Scheduled Run:</span>
                            <span className="value">
                                {status?.cronStatus?.nextRun
                                    ? `${new Date(status.cronStatus.nextRun).toLocaleString()} (testing only)`
                                    : 'Testing only'}
                            </span>
                        </div>
                        <div className="status-item">
                            <span className="label">Weekly Schedule (UTC):</span>
                            <span className="value">{status?.cronStatus?.schedule || 'Unknown'}</span>
                        </div>
                        <div className="status-item">
                            <span className="label">Execution State:</span>
                            <span className="value">{status?.cronStatus?.running ? 'Running now' : 'Idle'}</span>
                        </div>
                    </div>

                    <div className="action-buttons">
                        <button
                            className={`toggle-button ${status?.gasDistributionEnabled ? 'disable' : 'enable'}`}
                            onClick={toggleDistribution}
                            disabled={loading}
                        >
                            {status?.gasDistributionEnabled ? 'Disable Distribution' : 'Enable Distribution'}
                        </button>
                        <button
                            className="trigger-button"
                            onClick={triggerDistribution}
                            disabled={triggering || reassessing}
                        >
                            {triggering ? 'Running Distribution...' : 'Run Distribution Now'}
                        </button>
                        <button
                            className="trigger-button reassess-button"
                            onClick={triggerReWorthAssessment}
                            disabled={triggering || reassessing}
                        >
                            {reassessing ? 'Running Quarterly Review...' : 'Run Quarterly Review for Onboarded Users'}
                        </button>
                    </div>

                    {message && <div className={`message ${message.type}`}>{message.text}</div>}
                </div>

                {status?.salaryX && (
                    <section className="admin-card">
                        <h2>Salary posts on X</h2>
                        <p>{status.salaryX.connected ? '@SalariesScience is connected.' : 'Connect @SalariesScience to publish salary estimates.'}</p>
                        {!status.salaryX.configured && <p>Set <code>X_OAUTH2_CLIENT_ID</code> on the server to enable authorization.</p>}
                        <p>Register this callback URL in the X Developer Console.</p>
                        <p className="salary-x-callback"><code>{status.salaryX.redirectUri}</code></p>
                        <button type="button" className="trigger-button" onClick={connectX}
                            disabled={connectingX || !status.salaryX.configured}>
                            {connectingX ? 'Opening X…' : status.salaryX.connected ? 'Reconnect @SalariesScience' : 'Connect @SalariesScience'}
                        </button>
                        {xError && <p className="message error" role="alert">{xError}</p>}
                    </section>
                )}

                {triggering && (
                    <div className="admin-card processing-card">
                        <h2>Processing Distribution</h2>
                        <div className="loader-container">
                            <div className="loader"></div>
                            <p>The distribution process is running. This may take a few minutes depending on the number of users and networks.</p>
                        </div>
                    </div>
                )}

                {reassessing && (
                    <div className="admin-card processing-card">
                        <h2>Processing Quarterly Review</h2>
                        <div className="loader-container">
                            <div className="loader"></div>
                            <p>The quarterly active-user review and re-worth-assessment is running for all onboarded users. This may take several minutes.</p>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default Admin;

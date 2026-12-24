import express from 'express';
import { GlobalDataService } from '../services/GlobalDataService.js';
import { CronExecutionLockedError } from '../services/CronService.js';
import { cronService } from '../services/cronServiceInstance.js';
import { requireAdmin } from '../middleware/privilegedAuth.js';
import { frontendOrigin } from '../services/salaryCalculator/input.js';
import {
    finishSalaryXConnection, salaryXCallbackPath, salaryXConnectionStatus, salaryXStateLifetimeMs, startSalaryXConnection,
} from '../services/salaryCalculator/xConnection.js';

const router = express.Router();

const salaryXCookie = 'salary_x_browser';
const salaryXCookieOptions = {
    httpOnly: true, sameSite: 'lax' as const, secure: process.env.NODE_ENV === 'production', path: salaryXCallbackPath,
};

router.post('/salary-x/start', requireAdmin, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const flow = await startSalaryXConnection();
    if (!flow) {
        res.status(503).json({ error: 'Set X_OAUTH2_CLIENT_ID to connect @SalariesScience.' });
        return;
    }
    res.cookie(salaryXCookie, flow.browser, { ...salaryXCookieOptions, maxAge: salaryXStateLifetimeMs });
    res.json({ authorizeUrl: flow.authorizeUrl });
});

router.get('/salary-x/callback', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const browser = req.get('cookie')?.match(/(?:^|;\s*)salary_x_browser=([\w-]{43})(?:;|$)/)?.[1];
    const { state, code } = req.query;
    const result = browser && typeof state === 'string' && /^[\w-]{43}$/.test(state)
        ? await finishSalaryXConnection(state, browser, typeof code === 'string' ? code : undefined)
        : 'invalid';
    if (result !== 'invalid') res.clearCookie(salaryXCookie, salaryXCookieOptions);
    res.redirect(303, frontendOrigin() + '/admin?xSetup=' + result);
});

/**
 * GET /api/admin/status
 * Get the current status of the crypto distribution
 */
router.get('/status', requireAdmin, async (req, res) => {
    try {
        const isEnabled = await GlobalDataService.isGasDistributionEnabled();
        const cronStatus = cronService.getCronStatus();

        res.json({
            gasDistributionEnabled: isEnabled,
            cronStatus: cronStatus.weeklyGasDistribution,
            salaryX: await salaryXConnectionStatus()
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to get status' });
    }
});

/**
 * POST /api/admin/toggle-distribution
 * Enable or disable crypto distribution
 */
router.post('/toggle-distribution', requireAdmin, async (req: express.Request, res: express.Response) => {
    const { enabled } = req.body;

    if (typeof enabled !== 'boolean') {
        res.status(400).json({ error: 'Invalid enabled status' });
        return;
    }

    try {
        const success = await GlobalDataService.setGasDistributionEnabled(enabled);
        if (success) {
            res.json({ message: `Gas distribution ${enabled ? 'enabled' : 'disabled'} successfully`, enabled });
        } else {
            res.status(500).json({ error: 'Failed to update gas distribution status' });
        }
    } catch (error) {
        res.status(500).json({ error: 'Failed to toggle distribution' });
    }
});

/**
 * POST /api/admin/trigger-distribution
 * Manually trigger the crypto distribution
 */
router.post('/trigger-distribution', requireAdmin, async (req, res) => {
    try {
        // Note: This starts the distribution process in the background if it's long-running,
        // or waits for it if it's manageable. In CronService it returns the result.
        const result = await cronService.runWeeklyGasDistribution(true);
        res.json({ message: 'Distribution triggered successfully', result });
    } catch (error) {
        if (error instanceof CronExecutionLockedError) {
            res.status(409).json({
                error: 'Another admin/cron task is already running',
                requestedTask: error.requestedTask,
                runningTask: error.runningTask,
                message: error.message
            });
            return;
        }
        console.error('Error triggering distribution:', error);
        res.status(500).json({ error: 'Failed to trigger distribution', message: error instanceof Error ? error.message : 'Unknown error' });
    }
});

/**
 * POST /api/admin/trigger-re-worth-assessment
 * Manually trigger quarterly active-user review and re-worth-assessment for all onboarded users
 */
router.post('/trigger-re-worth-assessment', requireAdmin, async (_req, res) => {
    try {
        const result = await cronService.runQuarterlyEvaluation(true);
        res.json({
            message: 'Reevaluation run finished',
            result
        });
    } catch (error) {
        if (error instanceof CronExecutionLockedError) {
            res.status(409).json({
                error: 'Another admin/cron task is already running',
                requestedTask: error.requestedTask,
                runningTask: error.runningTask,
                message: error.message
            });
            return;
        }
        console.error('Error triggering quarterly re-worth-assessment:', error);
        res.status(500).json({
            error: 'Failed to trigger quarterly re-worth-assessment',
            message: error instanceof Error ? error.message : 'Unknown error'
        });
    }
});

export default router;

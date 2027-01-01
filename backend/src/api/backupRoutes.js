const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const auth = require('../middleware/auth');
const { performBackup, BACKUP_DIR } = require('../../scripts/backup');

const adminAuth = auth(['ADMIN']);
const ALLOWED_BACKUP_EXTENSIONS = new Set(['.sql', '.json', '.gz', '.zip', '.dump']);

const triggerAuth = (req, res, next) => {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.authorization;
  if (cronSecret && authHeader && typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match ? match[1].trim() : '';
    const tokenBuf = Buffer.from(token);
    const secretBuf = Buffer.from(cronSecret);
    if (tokenBuf.length === secretBuf.length && crypto.timingSafeEqual(tokenBuf, secretBuf)) {
      return next();
    }
  }
  return adminAuth(req, res, next);
};

// Endpoint for Vercel Cron or manual cloud backup trigger
router.all('/trigger', triggerAuth, async (req, res) => {
  try {
    const result = await performBackup();
    if (result.success) {
      return res.json({
        status: 'ok',
        message: 'Cloud backup triggered successfully',
        data: result
      });
    } else {
      return res.status(500).json({
        status: 'error',
        message: 'Cloud backup failed',
        details: result.error,
        logs: result.logs
      });
    }
  } catch (error) {
    console.error('Backup API error:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Server error triggering backup',
      details: error.message
    });
  }
});

// Endpoint to check Cloud Backup configuration status
router.get('/status', adminAuth, (req, res) => {
  const hasClientId = Boolean(process.env.GOOGLE_CLIENT_ID);
  const hasClientSecret = Boolean(process.env.GOOGLE_CLIENT_SECRET);
  const hasRefreshToken = Boolean(process.env.GOOGLE_REFRESH_TOKEN && process.env.GOOGLE_REFRESH_TOKEN !== 'your_refresh_token_here');
  const hasFolderId = Boolean(process.env.DRIVE_FOLDER_ID && process.env.DRIVE_FOLDER_ID !== 'your_drive_folder_id_here');

  const gdriveReady = hasClientId && hasClientSecret && hasRefreshToken && hasFolderId;

  let files = [];
  try {
    if (fs.existsSync(BACKUP_DIR)) {
      files = fs.readdirSync(BACKUP_DIR)
        .filter(f => f.startsWith('backup-') && (f.endsWith('.sql') || f.endsWith('.json')))
        .map(file => {
          const filePath = path.join(BACKUP_DIR, file);
          const stats = fs.statSync(filePath);
          return {
            fileName: file,
            sizeBytes: stats.size,
            sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
            createdAt: stats.mtime
          };
        })
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
  } catch (e) {
    console.error('Error reading backup directory:', e);
  }

  res.json({
    status: 'ok',
    cloudBackup: {
      provider: 'Google Drive',
      gdriveReady,
      details: {
        hasClientId,
        hasClientSecret,
        hasRefreshToken,
        hasFolderId
      },
      schedule: 'Vercel Cron (Daily at 01:00 AM UTC)',
      totalBackupsCount: files.length,
      lastBackup: files[0] || null
    }
  });
});

// Endpoint to list existing backup files
router.get('/list', adminAuth, (req, res) => {
  try {
    if (!fs.existsSync(BACKUP_DIR)) {
      return res.json({ status: 'ok', backups: [] });
    }
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('backup-') && (f.endsWith('.sql') || f.endsWith('.json')))
      .map(file => {
        const filePath = path.join(BACKUP_DIR, file);
        const stats = fs.statSync(filePath);
        return {
          fileName: file,
          sizeBytes: stats.size,
          sizeMB: (stats.size / (1024 * 1024)).toFixed(2),
          createdAt: stats.mtime
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json({ status: 'ok', backups: files });
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

// Endpoint to download a specific backup file
router.get('/download/:filename', adminAuth, (req, res) => {
  try {
    const filename = req.params.filename;
    if (
      !filename ||
      typeof filename !== 'string' ||
      filename.includes('..') ||
      filename.includes('/') ||
      filename.includes('\\') ||
      path.basename(filename) !== filename
    ) {
      return res.status(400).json({ status: 'error', message: 'Invalid backup filename' });
    }

    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_BACKUP_EXTENSIONS.has(ext)) {
      return res.status(400).json({ status: 'error', message: 'Invalid backup file type' });
    }

    const resolvedDir = path.resolve(BACKUP_DIR);
    const filePath = path.resolve(resolvedDir, filename);
    if (!filePath.startsWith(resolvedDir + path.sep)) {
      return res.status(400).json({ status: 'error', message: 'Invalid backup file path' });
    }

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return res.status(404).json({ status: 'error', message: 'Backup file not found' });
    }

    res.download(filePath, filename);
  } catch (error) {
    res.status(500).json({ status: 'error', message: error.message });
  }
});

module.exports = router;

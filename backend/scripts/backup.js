const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { google } = require('googleapis');
const prisma = require('../src/config/prisma');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

// Determine writeable backup directory
function getBackupDir() {
  const localDir = path.join(__dirname, '../backups');
  try {
    if (!fs.existsSync(localDir)) {
      fs.mkdirSync(localDir, { recursive: true });
    }
    // Test write permission
    const testFile = path.join(localDir, `.test_${Date.now()}`);
    fs.writeFileSync(testFile, 'test');
    fs.unlinkSync(testFile);
    return localDir;
  } catch (e) {
    const tmpDir = path.join(os.tmpdir(), 'judes-kitchen-backups');
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true });
    }
    return tmpDir;
  }
}

const BACKUP_DIR = getBackupDir();
const LOG_FILE = path.join(BACKUP_DIR, 'backup.log');

function log(message, logsContainer = []) {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}`;
  console.log(logMessage);
  logsContainer.push(logMessage);
  try {
    fs.appendFileSync(LOG_FILE, logMessage + '\n');
  } catch (err) {
    // Ignore log file append errors on serverless
  }
}

function getPgDumpPath() {
  if (process.platform === 'win32') {
    const standardPaths = [
      'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe',
      'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe',
      'C:\\Program Files\\PostgreSQL\\14\\bin\\pg_dump.exe'
    ];
    for (const p of standardPaths) {
      if (fs.existsSync(p)) return p;
    }
  }
  return 'pg_dump';
}

async function runExecFile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { shell: false }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function getDatabaseUrl() {
  const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!url) {
    throw new Error('No DATABASE_URL or DIRECT_URL found in .env');
  }
  return url;
}

async function uploadToGoogleDrive(filePath, fileName, mimeType = 'application/sql', logsContainer = []) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;
  const folderId = process.env.DRIVE_FOLDER_ID;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || 'https://developers.google.com/oauthplayground';

  if (!refreshToken || refreshToken === 'your_refresh_token_here') {
    log('GOOGLE_REFRESH_TOKEN not set or is placeholder, skipping Google Drive upload.', logsContainer);
    return false;
  }
  if (!folderId || folderId === 'your_drive_folder_id_here') {
    log('DRIVE_FOLDER_ID not defined in .env, skipping Google Drive upload.', logsContainer);
    return false;
  }

  try {
    const oauth2Client = new google.auth.OAuth2(
      clientId,
      clientSecret,
      redirectUri
    );

    oauth2Client.setCredentials({ refresh_token: refreshToken });

    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    
    // Check if a backup with the same name already exists to prevent duplicates
    const res = await drive.files.list({
      q: `'${folderId}' in parents and name='${fileName}' and trashed=false`,
      fields: 'files(id, name)',
    });

    if (res.data.files && res.data.files.length > 0) {
      log(`File ${fileName} already exists in Google Drive. Overwriting...`, logsContainer);
      const fileId = res.data.files[0].id;
      await drive.files.update({
        fileId: fileId,
        media: {
          mimeType: mimeType,
          body: fs.createReadStream(filePath)
        }
      });
      log(`Successfully updated existing backup ${fileName} in Google Drive.`, logsContainer);
      return true;
    }

    // Create new file
    const fileMetadata = {
      name: fileName,
      parents: [folderId]
    };
    const media = {
      mimeType: mimeType,
      body: fs.createReadStream(filePath)
    };

    await drive.files.create({
      resource: fileMetadata,
      media: media,
      fields: 'id'
    });
    
    log(`Successfully uploaded ${fileName} to Google Drive.`, logsContainer);
    return true;
  } catch (error) {
    log(`Error uploading to Google Drive: ${error.message}`, logsContainer);
    return false;
  }
}

function manageRetention(logsContainer = []) {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('backup-') && (f.endsWith('.sql') || f.endsWith('.json')));

    const backupData = files.map(file => {
      const dateStr = file.replace('backup-', '').replace('.sql', '').replace('.json', '');
      const date = new Date(dateStr);
      return { file, date };
    }).filter(b => !isNaN(b.date.getTime()));

    backupData.sort((a, b) => b.date - a.date);

    const keepFiles = new Set();
    // 1. Keep last 7 daily backups
    backupData.slice(0, 7).forEach(b => keepFiles.add(b.file));
    // 2. Keep last 4 weekly backups (Sundays)
    backupData.filter(b => b.date.getDay() === 0).slice(0, 4).forEach(b => keepFiles.add(b.file));
    // 3. Keep last 3 monthly backups (1st of month)
    backupData.filter(b => b.date.getDate() === 1).slice(0, 3).forEach(b => keepFiles.add(b.file));

    let deletedCount = 0;
    backupData.forEach(b => {
      if (!keepFiles.has(b.file)) {
        try {
          fs.unlinkSync(path.join(BACKUP_DIR, b.file));
          log(`Retention Policy: Deleted old backup ${b.file}`, logsContainer);
          deletedCount++;
        } catch (err) {
          log(`Failed to delete ${b.file}: ${err.message}`, logsContainer);
        }
      }
    });

    if (deletedCount === 0) {
      log('Retention Policy: No old backups needed to be deleted.', logsContainer);
    }
  } catch (err) {
    log(`Retention policy error: ${err.message}`, logsContainer);
  }
}

// Full Prisma JSON Data Backup Fallback for Serverless / Non-pg_dump environments
async function prismaJsonBackup(filePath) {
  const data = {
    exportedAt: new Date().toISOString(),
    system: "Jude's Kitchen POS",
    models: {}
  };

  const modelsToExport = [
    'restaurantSettings', 'user', 'license', 'device', 'category', 'product', 
    'supplier', 'purchaseOrder', 'purchaseOrderItem', 'customer', 'order', 
    'salesReturn', 'salesReturnItem', 'orderItem', 'purchaseReturn', 
    'purchaseReturnItem', 'inventoryLog', 'payment', 'expense', 'purchase', 
    'purchasePayment', 'purchaseItem', 'expenseCategory', 'userActivity', 
    'tableSection', 'table', 'kOT', 'kOTItem', 'shift', 'rawMaterial', 
    'rawMaterialPurchase', 'rawMaterialPurchaseItem', 'stockMovement', 'wastageEntry', 
    'recipeMatrix', 'productionBatch', 'productionBatchItem'
  ];

  for (const model of modelsToExport) {
    if (prisma[model] && typeof prisma[model].findMany === 'function') {
      try {
        data.models[model] = await prisma[model].findMany();
      } catch (e) {
        data.models[model] = [];
      }
    }
  }

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

async function performBackup() {
  const logsContainer = [];
  const dateStr = new Date().toISOString().split('T')[0];
  let fileName = `backup-${dateStr}.sql`;
  let filePath = path.join(BACKUP_DIR, fileName);
  let mimeType = 'application/sql';
  let isDriveUploaded = false;
  
  log(`Starting database backup operation for ${dateStr}...`, logsContainer);

  try {
    const dbUrl = getDatabaseUrl();
    const pgDumpBin = getPgDumpPath();
    const pgDumpArgs = [`--dbname=${dbUrl}`, '-F', 'p', '-O', '-f', filePath];

    let pgDumpSuccess = false;
    try {
      await runExecFile(pgDumpBin, pgDumpArgs);
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
        pgDumpSuccess = true;
        log(`Successfully created pg_dump SQL backup at ${filePath}`, logsContainer);
      }
    } catch (err) {
      log(`pg_dump standard utility failed or unavailable (${err.message}). Using Prisma Direct Snapshot Fallback...`, logsContainer);
    }

    if (!pgDumpSuccess) {
      fileName = `backup-${dateStr}.json`;
      filePath = path.join(BACKUP_DIR, fileName);
      mimeType = 'application/json';
      await prismaJsonBackup(filePath);
      log(`Successfully created Prisma snapshot JSON backup at ${filePath}`, logsContainer);
    }
    
    // Apply Retention Policy
    manageRetention(logsContainer);

    // Cloud Upload to Google Drive
    isDriveUploaded = await uploadToGoogleDrive(filePath, fileName, mimeType, logsContainer);

    log(`Backup process completed successfully.`, logsContainer);
    return {
      success: true,
      fileName,
      filePath,
      driveUploaded: isDriveUploaded,
      logs: logsContainer,
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    log(`Backup process failed: ${error.message}`, logsContainer);
    return {
      success: false,
      error: error.message,
      logs: logsContainer,
      timestamp: new Date().toISOString()
    };
  }
}

if (require.main === module) {
  performBackup().then(res => {
    if (!res.success) process.exit(1);
  });
}

module.exports = {
  performBackup,
  BACKUP_DIR
};

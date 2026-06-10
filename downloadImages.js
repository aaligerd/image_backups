const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const pgClient = require('./db/pgClient');

// Ensure the images directory exists in the workspace
const IMAGES_DIR = path.resolve('images');
if (!fs.existsSync(IMAGES_DIR)) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
}

// Utility to sleep for a given number of milliseconds
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Flag to handle graceful shutdown on SIGINT/SIGTERM
let isShuttingDown = false;

process.on('SIGINT', () => {
  console.log('\n[INFO] Graceful shutdown requested (Ctrl+C). Completing the current download and exiting...');
  isShuttingDown = true;
});

process.on('SIGTERM', () => {
  console.log('\n[INFO] Termination signal received. Completing the current download and exiting...');
  isShuttingDown = true;
});

/**
 * Extracts and sanitizes a filename for Windows from an image URL.
 * Prepends the article ID to guarantee uniqueness.
 */
function getLocalFileName(id, imageUrl) {
  try {
    const parsedUrl = new URL(imageUrl);
    const pathname = decodeURIComponent(parsedUrl.pathname);
    let base = path.basename(pathname);
    
    // Check if there is an extension in the base name
    let ext = path.extname(base);
    if (!ext) {
      // Check query params for format
      const format = parsedUrl.searchParams.get('format');
      if (format) {
        ext = '.' + format;
      } else {
        ext = '.jpg'; // default fallback extension
      }
    }
    
    // Extract base name without extension
    const nameWithoutExt = base.endsWith(ext) ? base.slice(0, -ext.length) : base;
    
    // Sanitize Windows invalid filename characters: \ / : * ? " < > | and control characters
    let sanitizedName = nameWithoutExt.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    if (!sanitizedName || sanitizedName.trim() === '') {
      sanitizedName = 'image';
    }
    
    return `${id}_${sanitizedName}${ext}`;
  } catch (err) {
    return `${id}_image.jpg`; // absolute fallback
  }
}

/**
 * Spawns curl.exe to download the image with a Referer header.
 */
function downloadImage(url, destPath) {
  return new Promise((resolve, reject) => {
    // Spawn curl.exe with:
    // -f (fail silently on server errors like 404)
    // -L (follow redirects)
    // -H "Referer: https://newseisamay.com/"
    // -o <destPath>
    const curl = spawn('curl.exe', [
      '-f',
      '-L',
      '-H', 'Referer: https://newseisamay.com/',
      '-o', destPath,
      url
    ]);

    let stderr = '';
    curl.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    curl.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`curl exited with code ${code}. Stderr: ${stderr.trim()}`));
      }
    });

    curl.on('error', (err) => {
      reject(err);
    });
  });
}

async function main() {
  console.log('[START] Starting Image Downloader...');
  console.log(`[INFO] Images directory: ${IMAGES_DIR}`);
  
  try {
    await pgClient.connect();
    console.log('[INFO] Connected to database successfully.');
    
    let processedCount = 0;
    
    while (!isShuttingDown) {
      // Fetch batch of 10 rows where localpath is null or empty
      const query = `
        SELECT id, image_url 
        FROM news_articles 
        WHERE image_url IS NOT NULL 
          AND image_url <> '' 
          AND (localpath IS NULL OR localpath = '') 
        ORDER BY id ASC 
        LIMIT 10
      `;
      
      const res = await pgClient.query(query);
      const batch = res.rows;
      
      if (batch.length === 0) {
        console.log('[INFO] No more images to download. All rows processed!');
        break;
      }
      
      console.log(`\n[BATCH] Fetched ${batch.length} rows to process.`);
      
      for (const row of batch) {
        if (isShuttingDown) break;
        
        const { id, image_url } = row;
        const filename = getLocalFileName(id, image_url);
        const destPath = path.join(IMAGES_DIR, filename);
        
        console.log(`[PROCESS] [ID: ${id}] Downloading image: ${image_url}`);
        
        try {
          // Download using curl
          await downloadImage(image_url, destPath);
          
          // Verify file actually exists and has size > 0
          if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
            // Update database with absolute path
            await pgClient.query(
              'UPDATE news_articles SET localpath = $1 WHERE id = $2',
              [destPath, id]
            );
            processedCount++;
            console.log(`[SUCCESS] [ID: ${id}] Saved to: ${destPath} and updated database.`);
          } else {
            throw new Error('Downloaded file is empty or missing.');
          }
        } catch (downloadErr) {
          console.error(`[ERROR] [ID: ${id}] Download failed: ${downloadErr.message}`);
          
          // Clean up partial file if it exists
          if (fs.existsSync(destPath)) {
            try {
              fs.unlinkSync(destPath);
            } catch (unlinkErr) {
              // Ignore unlink errors
            }
          }
          
          // To prevent infinite loops on invalid URLs, mark localpath as FAILED
          const failedStatus = `FAILED: ${downloadErr.message.slice(0, 100)}`;
          await pgClient.query(
            'UPDATE news_articles SET localpath = $1 WHERE id = $2',
            [failedStatus, id]
          );
          console.log(`[INFO] [ID: ${id}] Updated database localpath to: "${failedStatus}"`);
        }
        
        // Sleep for 5 seconds before the next download (if not shutting down and not the last overall row)
        if (!isShuttingDown) {
          console.log('[SLEEP] Waiting 5 seconds...');
          await sleep(5000);
        }
      }
    }
    
    console.log(`\n[FINISHED] Session finished. Total images successfully downloaded this session: ${processedCount}`);
    
  } catch (err) {
    console.error('[CRITICAL] Database connection or query error:', err);
  } finally {
    try {
      await pgClient.end();
      console.log('[INFO] Database connection closed.');
    } catch (closeErr) {
      // Ignore client close errors
    }
  }
}

main();

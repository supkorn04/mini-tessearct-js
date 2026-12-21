// =====================================================
// Ref Code Scanner: the logic of the page
// Flow: load photo -> drag crop box -> clean up image -> OCR once -> validate
// =====================================================

// ---------- Settings you can tune ----------
const CODE_REGEX = /^[A-Z0-9/]{4,30}$/; // letters, numbers and "/", 4 to 30 characters
const MIN_CONF   = 60;                 // below this confidence, ask the user to check
const MAX_WIDTH  = 1500;               // shrink big photos to this width (faster OCR)
const MIN_HEIGHT = 48;                 // enlarge tiny crops to at least this height
const ALLOWED    = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/';

// ---------- Grab the page elements we need ----------
const $ = (id) => document.getElementById(id);
const fileEl       = $('file');
const fileCameraEl = $('fileCamera');
const scanBtn  = $('scan');
const stage    = $('stage');
const ctx      = stage.getContext('2d');
const statusEl = $('status');
const hintEl   = $('hint');
const rotateBar      = $('rotateBar');
const rotateLeftBtn  = $('rotateLeft');
const rotateRightBtn = $('rotateRight');
const codeEl   = $('code');
const confEl   = $('conf');
const debugEl  = $('debug');
const info     = $('file-info');

// ---------- Variables that change while the app runs ----------
let worker = null; // the OCR engine. Created ONCE, reused for every scan
let img    = null; // the loaded photo
let scale  = 1;    // how much the photo is shrunk to fit on screen
let sel    = null; // the crop box in photo pixels: { x, y, w, h }
let start  = null; // where the finger/mouse first touched while dragging


// =====================================================
// 1. Warm up the OCR worker as soon as the page opens
//    (loading takes a few seconds, so we do it early)
// =====================================================
async function startOcr() {
  try {
    worker = await Tesseract.createWorker('eng');
    await worker.setParameters({
      tessedit_pageseg_mode: '7',        // 7 = "the image is one line of text"
      tessedit_char_whitelist: ALLOWED,  // only look for letters and numbers
    });
    statusEl.textContent = 'Ready. Take or choose a photo.';
    scanBtn.disabled = !img; // enable the button if a photo is already loaded
  } catch (e) {
    statusEl.textContent = 'Could not load OCR engine: ' + e.message;
  }
}
startOcr();


// =====================================================
// 2. Load the photo the user picked and draw it on the canvas
// =====================================================
// Both buttons (camera and gallery) use the same loader
fileEl.addEventListener('change', () => loadPhoto(fileEl));
fileCameraEl.addEventListener('change', () => loadPhoto(fileCameraEl));

async function loadPhoto(inputEl) {
  const file = inputEl.files[0];
  if (!file) return;

  img = await createImageBitmap(file, { imageOrientation: 'from-image' });
  showFileDetails(file, img); // fill the details box under the photo
  inputEl.value = ''; // lets the user pick the same photo again later

  layoutStage();
  stage.style.display = 'block';
  hintEl.hidden = false;
  rotateBar.hidden = false;

  sel = null;
  draw();

  scanBtn.disabled = !worker;
  codeEl.value = '';
  confEl.textContent = '';
  debugEl.hidden = true;
  statusEl.textContent = 'Step 1: rotate until the text is upright. Step 2: drag a box around the code.';
}

// Show file info and EXIF details of the chosen photo
async function showFileDetails(file, bitmap) {
  // File names come from the user, so make them safe before putting them in HTML
  const safe = (t) => String(t).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');

  let e = {};
  let gps = 'N/A';
  try {
    if (typeof exifr !== 'undefined') {
      const options = {
        pick: ['Make', 'Model', 'DateTimeOriginal', 'Orientation', 'ExposureTime',
               'ISO', 'FNumber', 'FocalLength', 'Flash', 'LensModel', 'Software'],
        gps: true,
      };
      e = (await exifr.parse(file, options)) || {};
      if (e.latitude != null && e.longitude != null) {
        gps = e.latitude.toFixed(5) + ', ' + e.longitude.toFixed(5);
      }
    }
  } catch (err) {
    e = {}; // a photo with broken EXIF must not stop the scanner
  }

  info.innerHTML = `
    <h3>File Details</h3>
    <strong>File Name:</strong> ${safe(file.name)} <br>
    <strong>File Type:</strong> ${safe(file.type)} <br>
    <strong>File Size:</strong> ${(file.size / (1024 * 1024)).toFixed(2)} MB <br>
    <strong>File Bitmap:</strong> ${bitmap.width} x ${bitmap.height} pixels <br>
    <strong>Last Modified:</strong> ${new Date(file.lastModified).toLocaleDateString()} <br>
    <strong>Camera:</strong> ${safe(e.Make ?? '?')} ${safe(e.Model ?? '')} <br>
    <strong>Taken:</strong> ${e.DateTimeOriginal ? e.DateTimeOriginal.toLocaleString() : '?'} <br>
    <strong>GPS Coordinates:</strong> ${gps} <br>
    <strong>Flash:</strong> ${safe(e.Flash ?? '?')} <br>
    <strong>Lens:</strong> ${safe(e.LensModel ?? '?')} <br>
    <strong>ISO:</strong> ${e.ISO ?? '?'} <br>
    <strong>Orientation:</strong> ${e.Orientation ?? '?'} <br>
  `;
  info.hidden = false;
}

// Size the canvas to fit the screen, based on the current photo
function layoutStage() {
  scale = Math.min(1, 480 / img.width);
  stage.width  = Math.round(img.width * scale);
  stage.height = Math.round(img.height * scale);
}

// Rotate the photo by 90 degrees (use 90 for right, -90 for left)
function rotatePhoto(degrees) {
  if (!img) return;

  // A new canvas whose width and height are swapped (a sideways photo becomes upright)
  const rotated = document.createElement('canvas');
  rotated.width  = img.height;
  rotated.height = img.width;
  const g = rotated.getContext('2d');

  // Move to the centre, turn, then draw the photo centred on that point
  g.translate(rotated.width / 2, rotated.height / 2);
  g.rotate((degrees * Math.PI) / 180);
  g.drawImage(img, -img.width / 2, -img.height / 2);

  // From now on, the rotated copy IS the photo (the crop and OCR use it too)
  img = rotated;
  sel = null;       // the old crop box no longer matches, so clear it
  layoutStage();
  draw();
  debugEl.hidden = true;
}

rotateLeftBtn.addEventListener('click',  () => rotatePhoto(-90));
rotateRightBtn.addEventListener('click', () => rotatePhoto(90));

// Draw the photo, plus the green crop box if there is one
function draw() {
  ctx.drawImage(img, 0, 0, stage.width, stage.height);
  if (sel) {
    ctx.strokeStyle = '#00c853';
    ctx.lineWidth = 3;
    ctx.strokeRect(sel.x * scale, sel.y * scale, sel.w * scale, sel.h * scale);
  }
}


// =====================================================
// 3. Drag to choose the crop box (finger or mouse)
// =====================================================

// Convert a pointer position on screen into a position on the original photo
function pointerToPhoto(e) {
  const r = stage.getBoundingClientRect();
  return {
    x: ((e.clientX - r.left) * (stage.width  / r.width))  / scale,
    y: ((e.clientY - r.top)  * (stage.height / r.height)) / scale,
  };
}

stage.addEventListener('pointerdown', (e) => {
  start = pointerToPhoto(e);
  stage.setPointerCapture(e.pointerId);
});

stage.addEventListener('pointermove', (e) => {
  if (!start) return;
  const p = pointerToPhoto(e);
  sel = {
    x: Math.min(start.x, p.x),
    y: Math.min(start.y, p.y),
    w: Math.abs(p.x - start.x),
    h: Math.abs(p.y - start.y),
  };
  draw();
});

stage.addEventListener('pointerup', () => {
  start = null;
});


// =====================================================
// 4. Clean up the image before OCR:
//    crop -> resize -> grayscale -> stretch contrast
// =====================================================
function prepareImage() {
  // If the user drew no box, use the whole photo
  const c = sel && sel.w > 10 && sel.h > 10
    ? sel
    : { x: 0, y: 0, w: img.width, h: img.height };

  // Work out the resize factor
  let s = Math.min(1, MAX_WIDTH / c.w);
  if (c.h * s < MIN_HEIGHT) s = Math.min(MIN_HEIGHT / c.h, MAX_WIDTH / c.w);

  // Draw the cropped area onto a new, resized canvas
  const out = document.createElement('canvas');
  out.width  = Math.max(1, Math.round(c.w * s));
  out.height = Math.max(1, Math.round(c.h * s));
  const o = out.getContext('2d', { willReadFrequently: true });
  o.drawImage(img, c.x, c.y, c.w, c.h, 0, 0, out.width, out.height);

  // Read every pixel. Each pixel is 4 numbers: red, green, blue, alpha
  const data = o.getImageData(0, 0, out.width, out.height);
  const px = data.data;
  const histogram = new Uint32Array(256); // counts how many pixels have each brightness

  // Turn each pixel into one grey value and count it
  for (let i = 0; i < px.length; i += 4) {
    const grey = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) | 0;
    px[i] = px[i + 1] = px[i + 2] = grey;
    histogram[grey]++;
  }

  // Find the darkest and brightest values (ignoring the extreme 2%)
  const total = px.length / 4;
  let low = 0, high = 255, running = 0;
  for (let v = 0; v < 256; v++) {
    running += histogram[v];
    if (running >= total * 0.02) { low = v; break; }
  }
  running = 0;
  for (let v = 255; v >= 0; v--) {
    running += histogram[v];
    if (running >= total * 0.02) { high = v; break; }
  }

  // Stretch so "low" becomes black and "high" becomes white
  const range = Math.max(1, high - low);
  for (let i = 0; i < px.length; i += 4) {
    const v = Math.max(0, Math.min(255, ((px[i] - low) * 255) / range));
    px[i] = px[i + 1] = px[i + 2] = v;
  }

  o.putImageData(data, 0, 0);
  return out;
}


// =====================================================
// 5. Run OCR once, then check the answer
// =====================================================
scanBtn.addEventListener('click', async () => {
  if (!img || !worker) return;

  scanBtn.disabled = true;
  statusEl.textContent = 'Reading…';

  try {
    const canvas = prepareImage();

    // Show what the OCR engine actually sees
    debugEl.src = canvas.toDataURL('image/png');
    debugEl.hidden = false;

    // The actual OCR call
    const { data } = await worker.recognize(canvas);

    // Keep only letters, numbers and "/", in capitals
    const text = data.text.replace(/[^A-Za-z0-9/]/g, '').toUpperCase();
    const conf = Math.round(data.confidence);

    codeEl.value = text;
    confEl.textContent = 'Confidence: ' + conf + '%';

    if (CODE_REGEX.test(text) && conf >= MIN_CONF) {
      statusEl.textContent = 'Looks good. Please check the code before using it.';
    } else {
      statusEl.textContent = 'Not sure about this one. Check it, adjust the box, or retake the photo.';
    }
  } catch (e) {
    statusEl.textContent = 'OCR failed: ' + e.message;
  } finally {
    scanBtn.disabled = false;
  }
});

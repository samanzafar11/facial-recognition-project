// Address of the FastAPI server (backend/main.py)
const API = "http://127.0.0.1:8000";
const MAX_DISTANCE = 2;   // two L2-normalised embeddings are never more than 2 apart
const MAX_SIDE = 1600;    // large phone photos are made smaller before sending

let threshold = 0.9129;   // replaced by the real value from /health
let online = null;

const $ = (id) => document.getElementById(id);

// ---------- Small helpers ----------
function showMessage(id, text, type = "") {
  $(id).textContent = text;
  $(id).className = `msg ${type}`;
}

// Creates an element. textContent is used, so a name can never run as HTML.
function make(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// Sends a request and returns the response, or throws a readable error
async function request(path, options) {
  let res;
  try {
    res = await fetch(API + path, options);
  } catch {
    checkServer();
    throw new Error("Could not reach the server. Check that it is running, then try again.");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data.detail === "string" ? data.detail : "The server could not process this file. Try another one.");
  }
  return res;
}

// Draws a photo on a canvas. The browser turns phone photos the right way up here,
// so the server receives an upright picture and the boxes match it.
async function fileToCanvas(file) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
  } catch {
    throw new Error(`${file.name} could not be opened. Use a JPG or PNG photo.`);
  } finally {
    URL.revokeObjectURL(img.src);
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
}

// Sends one picture to /predict/image and returns the faces found
async function recognise(blob) {
  const form = new FormData();
  form.append("file", blob, "photo.jpg");
  const res = await request("/predict/image", { method: "POST", body: form });
  return (await res.json()).predictions;
}

// ---------- Server status ----------
async function checkServer() {
  const wasOnline = online;
  try {
    const data = await (await fetch(`${API}/health`)).json();
    online = true;
    threshold = data.threshold ?? threshold;
    document.querySelectorAll(".limit").forEach((el) => (el.textContent = threshold));
  } catch {
    online = false;
  }
  $("status").textContent = online ? "Server running" : "Server not running";
  $("status").className = `status ${online ? "on" : "off"}`;
  $("offline-help").hidden = online;
  if (online && !wasOnline) loadPeople();
}

// ---------- People ----------
async function loadPeople() {
  const list = $("people-list");
  try {
    const data = await (await request("/gallery")).json();
    list.replaceChildren();
    if (data.count === 0) {
      list.append(make("li", "empty", "Nobody added yet. Add a person below, then recognise them in a photo."));
    }
    data.identities.forEach((name) => {
      const count = data.photo_counts[name];
      const info = make("div");
      info.append(make("div", "person-name", name));
      info.append(make("div", "person-photos", count === 1 ? "1 photo" : `${count} photos`));

      const remove = make("button", "remove", "Remove");
      remove.setAttribute("aria-label", `Remove ${name}`);
      remove.onclick = () => removePerson(name);

      const row = make("li");
      row.append(info, remove);
      list.append(row);
    });
  } catch (err) {
    list.replaceChildren(make("li", "empty", err.message));
  }
}

async function removePerson(name) {
  if (!confirm(`Remove ${name}? To add them again you will need their photos.`)) return;
  try {
    await request(`/gallery/${encodeURIComponent(name)}`, { method: "DELETE" });
    showMessage("add-msg", `Removed ${name}.`);
    loadPeople();
  } catch (err) {
    showMessage("add-msg", err.message, "bad");
  }
}

$("add-files").onchange = () => {
  $("add-preview").replaceChildren(
    ...[...$("add-files").files].map((file) => {
      const img = make("img");
      img.src = URL.createObjectURL(file);
      img.alt = file.name;
      return img;
    })
  );
};

$("add-form").onsubmit = async (event) => {
  event.preventDefault();
  const name = $("add-name").value.trim();
  const files = [...$("add-files").files];
  if (!name) return showMessage("add-msg", "Enter the person's name.", "bad");
  if (/[\/\\]/.test(name)) return showMessage("add-msg", "Use a name without slashes.", "bad");

  $("add-btn").disabled = true;
  try {
    // Check each photo first, and leave out the ones where no face is found
    const form = new FormData();
    form.append("name", name);
    const skipped = [];
    for (const [i, file] of files.entries()) {
      showMessage("add-msg", `Checking photo ${i + 1} of ${files.length}`);
      const blob = await canvasToBlob(await fileToCanvas(file));
      const faces = await recognise(blob);
      if (faces.length === 0) skipped.push(file.name);
      else form.append("files", blob, "photo.jpg");
    }
    if (skipped.length === files.length) {
      throw new Error("No face was found in these photos. Use clear photos facing the camera.");
    }

    const data = await (await request("/enroll", { method: "POST", body: form })).json();
    const used = data.photos_used === 1 ? "1 photo" : `${data.photos_used} photos`;
    const note = skipped.length ? ` No face found in: ${skipped.join(", ")}.` : "";
    showMessage("add-msg", `Added ${name} with ${used}.${note}`, "good");
    $("add-form").reset();
    $("add-preview").replaceChildren();
    loadPeople();
  } catch (err) {
    showMessage("add-msg", err.message, "bad");
  } finally {
    $("add-btn").disabled = false;
  }
};

// ---------- Showing the results ----------
function drawBoxes(ctx, faces) {
  // Lines and text grow with the picture, so they stay readable on large photos
  const unit = Math.max(ctx.canvas.width, ctx.canvas.height) / 100;
  ctx.font = `600 ${unit * 2.4}px "Barlow", sans-serif`;
  ctx.lineWidth = Math.max(2, unit * 0.4);
  faces.forEach((face) => {
    const [x, y, w, h] = face.bbox;
    ctx.fillStyle = ctx.strokeStyle = face.name === "Unknown" ? "#b4235a" : "#0b7a5b";
    ctx.strokeRect(x, y, w, h);
    const top = Math.max(0, y - unit * 3.6);
    ctx.fillRect(x - ctx.lineWidth / 2, top, ctx.measureText(face.name).width + unit * 2, unit * 3.6);
    ctx.fillStyle = "#fff";
    ctx.fillText(face.name, x + unit, top + unit * 2.6);
  });
}

// The ruler shows the face's distance from 0 to 2, with the limit marked on it
function makeRuler(distance) {
  const percent = (value) => `${(Math.min(value, MAX_DISTANCE) / MAX_DISTANCE) * 100}%`;
  const ruler = make("div", "ruler");
  const track = make("div", "ruler-track");
  const match = make("div", "ruler-match");
  match.style.width = percent(threshold);
  track.append(match);
  const limit = make("div", "ruler-limit");
  limit.style.left = percent(threshold);
  const limitText = make("span", "ruler-text mid", `limit ${threshold.toFixed(2)}`);
  limitText.style.left = percent(threshold);
  const dot = make("div", "ruler-dot");
  dot.style.left = percent(distance);
  ruler.append(track, limit, dot, make("span", "ruler-text", "same"), limitText, make("span", "ruler-text end", "different"));
  return ruler;
}

function showFaces(listId, faces, source) {
  const rows = faces.map((face) => {
    const known = face.name !== "Unknown";
    const row = make("li", `face ${known ? "known" : "unknown"}`);

    const crop = make("canvas");
    crop.width = crop.height = 128;
    crop.getContext("2d").drawImage(source, ...face.bbox, 0, 0, 128, 128);

    const text = make("div");
    text.append(make("div", "face-name", face.name));
    row.append(crop, text);
    if (face.distance === null) {
      text.append(make("div", "face-note", "Add people to compare with"));
    } else {
      text.append(make("div", "face-note", `Distance ${face.distance.toFixed(2)}`));
      row.append(makeRuler(face.distance));
    }
    return row;
  });
  $(listId).replaceChildren(...rows);
}

function faceCount(faces) {
  if (faces.length === 0) return "No face found.";
  return faces.length === 1 ? "1 face found." : `${faces.length} faces found.`;
}

// ---------- Photo ----------
async function openPhoto(file) {
  if (!file) return;
  $("photo-results").replaceChildren();
  showMessage("photo-msg", "Looking for faces");
  try {
    const picture = await fileToCanvas(file);
    const canvas = $("photo-canvas");
    canvas.width = picture.width;
    canvas.height = picture.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(picture, 0, 0);
    canvas.hidden = false;
    $("photo-drop").hidden = true;
    $("photo-again").hidden = false;

    const faces = await recognise(await canvasToBlob(picture));
    drawBoxes(ctx, faces);
    showFaces("photo-results", faces, picture);
    showMessage("photo-msg", faces.length ? faceCount(faces) : "No face found. Try a clearer photo facing the camera.");
  } catch (err) {
    showMessage("photo-msg", err.message, "bad");
  }
}

// ---------- Video ----------
async function openVideo(file) {
  if (!file) return;
  const form = new FormData();
  form.append("file", file);
  $("video-drop").hidden = true;
  $("video-out").hidden = true;
  $("video-stats").hidden = true;
  $("video-again").hidden = true;
  showMessage("video-msg", "Processing the video. This can take a few minutes, so keep this page open.");
  try {
    const res = await request("/predict/video", { method: "POST", body: form });
    const people = res.headers.get("X-Matches");
    $("video-people").textContent = people === "None" ? "Nobody from your list" : people.split(",").join(", ");
    $("video-frames").textContent = res.headers.get("X-Total-Frames");
    $("video-fps").textContent = `${Number(res.headers.get("X-Avg-FPS")).toFixed(1)} frames per second`;
    $("video-out").src = URL.createObjectURL(await res.blob());
    $("video-out").hidden = false;
    $("video-stats").hidden = false;
    showMessage("video-msg", "Done. Play the video to see the names.", "good");
  } catch (err) {
    $("video-drop").hidden = false;
    showMessage("video-msg", err.message, "bad");
    return;
  }
  $("video-again").hidden = false;
}

// Connects the file input, the "choose another" button and drag and drop
function setUpDrop(kind, open) {
  const input = $(`${kind}-file`);
  const drop = $(`${kind}-drop`);
  input.onchange = () => {
    open(input.files[0]);
    input.value = "";   // allows the same file to be chosen again
  };
  $(`${kind}-again`).onclick = () => input.click();
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove("over");
    open(e.dataTransfer.files[0]);
  };
}
setUpDrop("photo", openPhoto);
setUpDrop("video", openVideo);

// ---------- Webcam ----------
let stream = null;

$("camera-start").onclick = async () => {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true });
  } catch {
    showMessage("camera-msg", "The webcam could not start. Allow camera access in the browser and close other apps that use it.", "bad");
    return;
  }
  $("camera").srcObject = stream;
  await $("camera").play();
  $("camera-start").hidden = true;
  $("camera").hidden = $("camera-canvas").hidden = $("camera-stop").hidden = false;
  cameraLoop(stream);
};

// Takes a frame, sends it to the server, draws the boxes, then repeats until stopped
async function cameraLoop(current) {
  const video = $("camera");
  const overlay = $("camera-canvas");
  const frame = document.createElement("canvas");
  frame.width = overlay.width = video.videoWidth;
  frame.height = overlay.height = video.videoHeight;

  while (stream === current) {
    const start = performance.now();
    frame.getContext("2d").drawImage(video, 0, 0);
    try {
      const faces = await recognise(await canvasToBlob(frame));
      if (stream !== current) return;
      const ctx = overlay.getContext("2d");
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      drawBoxes(ctx, faces);
      showFaces("camera-results", faces, frame);
      const fps = 1000 / (performance.now() - start);
      showMessage("camera-msg", `${faceCount(faces)} ${fps.toFixed(1)} frames per second.`);
    } catch (err) {
      if (stream !== current) return;
      showMessage("camera-msg", err.message, "bad");
      await new Promise((r) => setTimeout(r, 2000));
    }
    await new Promise((r) => setTimeout(r, 60));
  }
}

function stopCamera() {
  if (!stream) return;
  stream.getTracks().forEach((track) => track.stop());
  stream = null;
  $("camera").srcObject = null;
  $("camera").hidden = $("camera-canvas").hidden = $("camera-stop").hidden = true;
  $("camera-start").hidden = false;
  $("camera-results").replaceChildren();
  showMessage("camera-msg", "Webcam stopped.");
}
$("camera-stop").onclick = stopCamera;

// ---------- Tabs ----------
document.querySelectorAll(".tab").forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach((t) => {
      const active = t === tab;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active);
      $(t.dataset.panel).hidden = !active;
    });
    if (tab.dataset.panel !== "camera-panel") stopCamera();
  };
});

// ---------- Start ----------
checkServer();
setInterval(checkServer, 5000);

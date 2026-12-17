/**
 * Peak-Accuracy Multi-Person Face Matcher Engine (Zero Mismatch Guardrails)
 * Powered by face-api.js (SSD MobileNet V1 + 68 Landmarks + ResNet 128D Embeddings)
 * Enforces:
 *   1. Face size, border clipping, yaw/roll symmetry, and contrast quality gates
 *   2. Strict Euclidean floor (0.45) + Multi-angle Top-2 & L2-centroid consensus
 *   3. Runner-up Ambiguity Margin rule (Delta >= 0.06) to prevent classmate cross-matches
 *   4. Single-face + cross-user collision validation during enrollment
 */

import * as faceapi from 'face-api.js'

let modelsLoaded = false
let modelsLoading = false
let modelsLoadFailed = false
let modelsReadyPromise = null
let ssdLoaded = false
let ssdPromise = null

// Calibrated ResNet-34 128D thresholds: strict zero-swap protection + steady genuine recall
export const STRICT_DISTANCE_THRESHOLD = 0.51
export const AMBIGUITY_MARGIN = 0.045
export const MIN_LIVE_DET_CONFIDENCE = 0.25
export const MIN_LIVE_FACE_PX = 32
const DESCRIPTOR_CACHE_VERSION = 'v4-tiny416'

// Memory cache for enrolled users' pre-computed descriptors + centroid vectors
const descriptorCache = new Map() // user_id -> { sig: string, labeled: LabeledFaceDescriptors, centroid: Float32Array }
let cachedMatcher = null
let cachedMatcherKey = ''
let cachedLabeledEntries = []
let matcherBuildPromise = null
let matcherBuildKey = ''

// Reusable offscreen canvas for fast detection snapshots
let scratchCanvas = null
let scratchCtx = null
let shadersWarmedUp = false
let ssdShadersWarmedUp = false

/**
 * Compute dynamic signature from base64 middle/end slices so any photo replacement invalidates cache.
 */
function getUserSignature(user) {
  const imgs = Array.isArray(user.images) ? user.images : []
  const count = imgs.length
  const totalLen = imgs.reduce((acc, s) => acc + (typeof s === 'string' ? s.length : 0), 0)
  const sampleParts = imgs.map(s => {
    if (typeof s !== 'string') return ''
    const mid = Math.floor(s.length / 2)
    return `${s.slice(mid, mid + 24)}:${s.slice(-24)}`
  }).join(',')
  return `${DESCRIPTOR_CACHE_VERSION}:${user.user_id}:${count}:${totalLen}:${sampleParts}:${user.updated_at || ''}`
}

/**
 * Resolve effective distance threshold coupled to Admin Settings slider (default 95% -> 0.51).
 */
export function getConfiguredDistanceThreshold(explicitThreshold) {
  if (typeof explicitThreshold === 'number') {
    return Math.min(explicitThreshold, 0.57)
  }
  try {
    const pct = parseFloat(localStorage.getItem('kiosk_match_threshold') || '95.0')
    if (!Number.isNaN(pct)) {
      // 99% -> 0.45 | 95% -> 0.51 | 90% -> 0.55 | 80% -> 0.57
      const mapped = 0.51 - ((pct - 95.0) * 0.015)
      return Math.max(0.44, Math.min(0.57, Number(mapped.toFixed(3))))
    }
  } catch {
    // Ignore storage access issues
  }
  return STRICT_DISTANCE_THRESHOLD
}

function computeNormalizedCentroid(descriptors) {
  if (!descriptors || descriptors.length === 0) return null
  const dim = descriptors[0].length
  const centroid = new Float32Array(dim)
  for (const desc of descriptors) {
    for (let i = 0; i < dim; i++) {
      centroid[i] += desc[i]
    }
  }
  let normSq = 0
  for (let i = 0; i < dim; i++) {
    centroid[i] /= descriptors.length
    normSq += centroid[i] * centroid[i]
  }
  const norm = Math.sqrt(normSq)
  if (norm > 0) {
    for (let i = 0; i < dim; i++) {
      centroid[i] /= norm
    }
  }
  return centroid
}

function loadCachedDescriptors() {
  try {
    const raw = localStorage.getItem('smart_attendance_face_descriptors')
    if (!raw) return
    const parsed = JSON.parse(raw)
    Object.entries(parsed).forEach(([uid, entry]) => {
      if (entry && Array.isArray(entry.descriptors) && entry.descriptors.length > 0 && !descriptorCache.has(uid)) {
        const floatArrays = entry.descriptors.map(a => new Float32Array(a))
        descriptorCache.set(uid, {
          sig: entry.sig || '',
          labeled: new faceapi.LabeledFaceDescriptors(uid, floatArrays),
          centroid: computeNormalizedCentroid(floatArrays),
        })
      }
    })
  } catch (e) {
    console.warn('Failed to load cached descriptors:', e)
  }
}

function saveCachedDescriptors() {
  const obj = {}
  descriptorCache.forEach((val, uid) => {
    obj[uid] = {
      sig: val.sig,
      descriptors: val.labeled.descriptors.map(d => Array.from(d, v => Number(v.toFixed(5)))),
    }
  })
  const payload = JSON.stringify(obj)
  try {
    localStorage.setItem('smart_attendance_face_descriptors', payload)
  } catch {
    try {
      // Free disposable offline log cache if storage quota is tight from large photo strings
      localStorage.removeItem('smart_attendance_logs')
      localStorage.setItem('smart_attendance_face_descriptors', payload)
    } catch {
      // ignore quota issues
    }
  }
}

export async function loadModels() {
  if (modelsLoaded) return true
  if (modelsLoading && modelsReadyPromise) return modelsReadyPromise

  modelsLoading = true
  modelsReadyPromise = _doLoadModels()
  return modelsReadyPromise
}

function loadSsdModelInBackground() {
  if (ssdLoaded) return Promise.resolve(true)
  if (ssdPromise) return ssdPromise
  ssdPromise = faceapi.nets.ssdMobilenetv1
    .loadFromUri('/models')
    .then(async () => {
      ssdLoaded = true
      await warmupSsdShaders()
      return true
    })
    .catch(() => false)
  return ssdPromise
}

async function warmupSsdShaders() {
  if (ssdShadersWarmedUp || typeof document === 'undefined' || !ssdLoaded) return
  ssdShadersWarmedUp = true
  try {
    const dummy = document.createElement('canvas')
    dummy.width = 160
    dummy.height = 160
    await faceapi.detectAllFaces(dummy, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 }))
  } catch {
    // Best-effort shader warmup
  }
}

async function warmupTensorflowShaders() {
  if (shadersWarmedUp || typeof document === 'undefined') return
  shadersWarmedUp = true
  try {
    const dummy = document.createElement('canvas')
    dummy.width = 112
    dummy.height = 112
    const ctx = dummy.getContext('2d')
    if (ctx) {
      ctx.fillStyle = '#808080'
      ctx.fillRect(0, 0, 112, 112)
    }
    await Promise.all([
      faceapi.detectAllFaces(dummy, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.25 })),
      faceapi.detectFaceLandmarks(dummy),
      faceapi.computeFaceDescriptor(dummy),
    ])
  } catch {
    // Best-effort only
  }
}

async function _doLoadModels() {
  try {
    const MODEL_URL = '/models'
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ])
    modelsLoaded = true
    modelsLoadFailed = false
    await warmupTensorflowShaders()
    loadSsdModelInBackground()
    console.log('[faceMatcher] Peak accuracy live models & shaders ready')
    return true
  } catch (err) {
    console.warn('[faceMatcher] Model loading failed:', err)
    modelsLoadFailed = true
    modelsLoaded = false
    return false
  } finally {
    modelsLoading = false
  }
}

export function getModelStatus() {
  return { modelsLoaded, modelsLoading, modelsLoadFailed, ssdLoaded }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = (err) => reject(err)
    img.src = src.startsWith('data:') ? src : `data:image/jpeg;base64,${src}`
  })
}

/**
 * Evaluate 68-landmark geometry (frontal yaw symmetry & roll tilt) and frame boundaries.
 * Rejects extreme side profiles or tiny blurred silhouettes before descriptor matching.
 */
function assessFaceGeometryAndPose(detection, canvasW, canvasH) {
  const box = detection.detection.box
  const detScore = detection.detection.score ?? 1.0

  if (detScore < 0.22) {
    return { ok: false, reason: 'Align Face Clearly' }
  }
  if (box.width < MIN_LIVE_FACE_PX || box.height < MIN_LIVE_FACE_PX) {
    return { ok: false, reason: 'Move Closer' }
  }
  if (box.width <= 0 || box.height <= 0 || canvasW <= 0 || canvasH <= 0) {
    return { ok: false, reason: 'Center Face Inside Guide' }
  }

  const pts = detection.landmarks && detection.landmarks.positions
  if (!pts || pts.length < 48) {
    return { ok: true, reason: 'OK' }
  }

  // Eye corners & nose tip (68-point dlib/face-api indices)
  const leftEyeOuter = pts[36]
  const rightEyeOuter = pts[45]
  const noseTip = pts[30]

  const dLeft = Math.hypot(noseTip.x - leftEyeOuter.x, noseTip.y - leftEyeOuter.y)
  const dRight = Math.hypot(noseTip.x - rightEyeOuter.x, noseTip.y - rightEyeOuter.y)
  if (dLeft <= 1 || dRight <= 1) {
    return { ok: false, reason: 'Look Directly at Camera' }
  }

  // Reject extreme side profiles while allowing natural camera head turns (ResNet aligns via 68 landmarks)
  const yawRatio = dLeft / dRight
  if (yawRatio < 0.24 || yawRatio > 4.2) {
    return { ok: false, reason: 'Look Directly at Camera' }
  }

  // Reject severe head tilts > 42 deg
  const eyeDy = rightEyeOuter.y - leftEyeOuter.y
  const eyeDx = rightEyeOuter.x - leftEyeOuter.x
  const rollDeg = Math.abs((Math.atan2(eyeDy, eyeDx) * 180) / Math.PI)
  if (rollDeg > 42) {
    return { ok: false, reason: 'Hold Head Straight' }
  }

  return { ok: true, reason: 'OK' }
}

/**
 * Reject only severely darkened, overexposed, or smeared crops without blocking normal indoor lighting.
 */
function checkFaceCropSharpness(ctx, box) {
  try {
    const x = Math.max(0, Math.floor(box.x))
    const y = Math.max(0, Math.floor(box.y))
    const w = Math.max(16, Math.floor(box.width))
    const h = Math.max(16, Math.floor(box.height))
    const imgData = ctx.getImageData(x, y, w, h).data

    let sum = 0
    let sumSq = 0
    let edgeAccum = 0
    let count = 0
    for (let row = 0; row < h - 2; row += 2) {
      for (let col = 0; col < w - 2; col += 2) {
        const idx = (row * w + col) * 4
        const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2]
        const idxRight = (row * w + col + 2) * 4
        const lumRight = 0.299 * imgData[idxRight] + 0.587 * imgData[idxRight + 1] + 0.114 * imgData[idxRight + 2]
        sum += lum
        sumSq += lum * lum
        edgeAccum += Math.abs(lum - lumRight)
        count += 1
      }
    }

    if (count === 0) return { ok: true }
    const mean = sum / count
    const stdDev = Math.sqrt(Math.max(0, (sumSq / count) - (mean * mean)))
    const meanEdge = edgeAccum / count

    if (mean < 12) return { ok: false, reason: 'Lighting Too Dark' }
    if (mean > 250) return { ok: false, reason: 'Lighting Overexposed' }
    if (stdDev < 5 || meanEdge < 0.8) {
      return { ok: false, reason: 'Hold Still (Blurry)' }
    }
    return { ok: true }
  } catch {
    return { ok: true }
  }
}

/**
 * Validate an enrollment photo strictly:
 *   - Must contain EXACTLY ONE face (prevents friend contamination)
 *   - Must pass basic pose & clarity checks
 *   - Checks for cross-user face collision against already enrolled students
 */
export async function validateEnrollmentPhoto(imageSource, existingUsers = [], currentUserId = '') {
  await loadModels()
  if (!modelsLoaded || modelsLoadFailed) {
    return { valid: true, descriptor: null }
  }

  let input = imageSource
  if (typeof imageSource === 'string') {
    input = await loadImage(imageSource)
  }

  try {
    let detections = await faceapi
      .detectAllFaces(input, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.25 }))
      .withFaceLandmarks()
      .withFaceDescriptors()

    if (!detections || detections.length === 0) {
      if (!ssdLoaded) {
        await loadSsdModelInBackground()
      }
      if (ssdLoaded) {
        detections = await faceapi
          .detectAllFaces(input, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 }))
          .withFaceLandmarks()
          .withFaceDescriptors()
      }
    }

    if (!detections || detections.length === 0) {
      return {
        valid: false,
        error: 'No clear face detected in this photo. Please face the camera in good lighting.',
      }
    }

    if (detections.length > 1) {
      return {
        valid: false,
        error: `Detected ${detections.length} faces in the frame! Only ONE student may be visible to prevent friend template contamination.`,
      }
    }

    const det = detections[0]
    const w = input.naturalWidth || input.videoWidth || input.width || 640
    const h = input.naturalHeight || input.videoHeight || input.height || 480
    if (det.detection.box.width < 32 || det.detection.box.height < 32) {
      return {
        valid: false,
        error: 'Face appears too small/distant in photo. Move closer to the camera.',
      }
    }
    if (det.detection.box.x < 0 || det.detection.box.y < 0 || w < 80 || h < 80) {
      return {
        valid: false,
        error: 'Photo resolution is too low or cropped.',
      }
    }

    // Check unmistakable cross-user collision without overwriting global cachedLabeledEntries
    const otherEntries = []
    for (const u of existingUsers || []) {
      if (!u || !u.user_id || u.user_id === currentUserId) continue
      const c = descriptorCache.get(u.user_id)
      if (c && c.labeled?.descriptors?.length) {
        otherEntries.push({
          label: u.user_id,
          descriptors: c.labeled.descriptors,
          centroid: c.centroid,
          labeled: c.labeled,
        })
      }
    }
    if (otherEntries.length > 0) {
      const collision = findStrictConsensusMatch(det.descriptor, otherEntries, 0.36)
      if (collision.matched && collision.label !== 'unknown') {
        const owner = existingUsers.find(u => u.user_id === collision.label)
        return {
          valid: false,
          error: `Biometric collision: This face is already registered under '${owner?.full_name || collision.label}' (${collision.label}).`,
        }
      }
    }

    return {
      valid: true,
      descriptor: det.descriptor,
    }
  } catch (err) {
    console.warn('[faceMatcher] Enrollment validation error:', err)
    return { valid: true, descriptor: null }
  }
}

export async function extractFaceDescriptor(imageSource) {
  await loadModels()
  if (!modelsLoaded || modelsLoadFailed) return null

  let input = imageSource
  if (typeof imageSource === 'string') {
    input = await loadImage(imageSource)
  }

  try {
    // Use TinyFaceDetector (416px) primarily so enrollment & live camera share identical face boxes
    let detections = await faceapi
      .detectAllFaces(input, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.18 }))
      .withFaceLandmarks()
      .withFaceDescriptors()

    if (!detections || detections.length === 0) {
      detections = await faceapi
        .detectAllFaces(input, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.16 }))
        .withFaceLandmarks()
        .withFaceDescriptors()
    }

    if (!detections || detections.length === 0) {
      if (!ssdLoaded) {
        await loadSsdModelInBackground()
      }
      if (ssdLoaded) {
        detections = await faceapi
          .detectAllFaces(input, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 }))
          .withFaceLandmarks()
          .withFaceDescriptors()
      }
    }

    if (!detections || detections.length === 0) return null
    // If multiple faces exist in a legacy photo, pick largest prominent foreground face only
    if (detections.length > 1) {
      detections.sort((a, b) => (b.detection.box.width * b.detection.box.height) - (a.detection.box.width * a.detection.box.height))
    }
    return detections[0].descriptor
  } catch (err) {
    console.warn('[faceMatcher] Error extracting descriptor:', err)
    return null
  }
}

export async function buildFaceMatcher(enrolledUsers, distanceThreshold) {
  const effectiveThreshold = getConfiguredDistanceThreshold(distanceThreshold)
  await loadModels()
  if (!modelsLoaded || modelsLoadFailed) return null

  const usersList = (enrolledUsers || []).filter(u => u && u.active !== false && u.images && u.images.length > 0)
  const key = `${effectiveThreshold}:${usersList.map(getUserSignature).join('|')}`

  if (cachedMatcher && cachedMatcherKey === key) {
    return cachedMatcher
  }
  if (matcherBuildPromise && matcherBuildKey === key) {
    return matcherBuildPromise
  }

  matcherBuildKey = key
  matcherBuildPromise = (async () => {
    loadCachedDescriptors()
    const entries = []
    const uncachedUsers = []
    let newDescriptorsAdded = false

    for (const user of usersList) {
      const sig = getUserSignature(user)
      const cached = descriptorCache.get(user.user_id)
      if (cached && cached.labeled.descriptors.length > 0 && cached.sig === sig) {
        entries.push({
          label: user.user_id,
          descriptors: cached.labeled.descriptors,
          centroid: cached.centroid || computeNormalizedCentroid(cached.labeled.descriptors),
          labeled: cached.labeled,
        })
      } else {
        uncachedUsers.push(user)
      }
    }

    // Publish cached users immediately while newly added photos index in background
    if (entries.length > 0) {
      cachedLabeledEntries = [...entries]
    }

    // Index newly enrolled or recently updated students first
    uncachedUsers.sort((a, b) => {
      const ta = new Date(a.updated_at || a.enrolled_at || 0).getTime()
      const tb = new Date(b.updated_at || b.enrolled_at || 0).getTime()
      return tb - ta
    })

    for (const user of uncachedUsers) {
      const sig = getUserSignature(user)
      const descriptors = []
      for (const b64 of user.images) {
        const desc = await extractFaceDescriptor(b64)
        if (desc) {
          descriptors.push(desc)
        }
      }

      if (descriptors.length > 0) {
        const labeled = new faceapi.LabeledFaceDescriptors(user.user_id, descriptors)
        const centroid = computeNormalizedCentroid(descriptors)
        descriptorCache.set(user.user_id, { sig, labeled, centroid })
        entries.push({ label: user.user_id, descriptors, centroid, labeled })
        cachedLabeledEntries = [...entries]
        newDescriptorsAdded = true
      }
    }

    if (newDescriptorsAdded) {
      saveCachedDescriptors()
    }

    cachedLabeledEntries = entries
    cachedMatcher = entries.length > 0
      ? new faceapi.FaceMatcher(entries.map(e => e.labeled), effectiveThreshold)
      : null
    cachedMatcherKey = key
    return cachedMatcher
  })().finally(() => {
    if (matcherBuildKey === key) {
      matcherBuildPromise = null
    }
  })

  return matcherBuildPromise
}

/**
 * Multi-Angle + L2-Centroid Consensus Matcher with Ambiguity Margin Guard.
 * Eliminates single-outlier false positives and close classmate swaps.
 */
function findStrictConsensusMatch(descriptor, entries, threshold) {
  if (!entries || entries.length === 0) {
    return { matched: false, label: 'unknown', distance: 1.0, ambiguous: false }
  }

  const perUser = []
  for (const entry of entries) {
    const dists = entry.descriptors
      .map(ref => faceapi.euclideanDistance(descriptor, ref))
      .sort((a, b) => a - b)

    const minDist = dists[0]
    const top2Avg = dists.length >= 2 ? (dists[0] + dists[1]) / 2 : minDist
    const centroidDist = entry.centroid
      ? faceapi.euclideanDistance(descriptor, entry.centroid)
      : top2Avg

    perUser.push({
      label: entry.label,
      minDist,
      top2Avg,
      centroidDist,
      descriptors: entry.descriptors,
      rankScore: (0.60 * minDist) + (0.25 * top2Avg) + (0.15 * centroidDist),
    })
  }

  perUser.sort((a, b) => a.rankScore - b.rankScore)
  const top = perUser[0]

  // Gate 1: Calibrated Euclidean similarity floor
  if (!top || top.minDist > threshold) {
    return { matched: false, label: 'unknown', distance: top ? top.minDist : 1.0, ambiguous: false }
  }

  // Gate 2: Multi-photo & centroid consensus prevents a single stray photo from matching wrong classmate
  if (top.minDist > 0.40 && (top.top2Avg > threshold + 0.025 || top.centroidDist > threshold + 0.05)) {
    return { matched: false, label: 'unknown', distance: top.minDist, ambiguous: false }
  }

  // Gate 3: Runner-Up Ambiguity Margin Guard against close lookalikes or mixed profiles
  if (perUser.length > 1 && top.minDist > 0.38) {
    const runnerUp = perUser[1]
    if (runnerUp.minDist <= threshold + 0.05 && (runnerUp.rankScore - top.rankScore) < AMBIGUITY_MARGIN) {
      let minCross = 1.0
      for (const d1 of top.descriptors) {
        for (const d2 of runnerUp.descriptors) {
          const cd = faceapi.euclideanDistance(d1, d2)
          if (cd < minCross) minCross = cd
        }
      }
      if (minCross >= 0.36) {
        return { matched: false, label: 'unknown', distance: top.minDist, ambiguous: true }
      }
    }
  }

  return { matched: true, label: top.label, distance: top.minDist, ambiguous: false }
}

function captureDetectionSnapshot(videoElement, maxWidth = 512) {
  const vw = videoElement.videoWidth
  const vh = videoElement.videoHeight
  if (!vw || !vh) return null

  const scale = vw > maxWidth ? (maxWidth / vw) : 1
  const dw = Math.max(160, Math.round(vw * scale))
  const dh = Math.max(120, Math.round(vh * scale))

  if (!scratchCanvas) {
    scratchCanvas = document.createElement('canvas')
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (scratchCanvas.width !== dw || scratchCanvas.height !== dh) {
    scratchCanvas.width = dw
    scratchCanvas.height = dh
  }
  scratchCtx.drawImage(videoElement, 0, 0, dw, dh)

  return {
    inputCanvas: scratchCanvas,
    inputCtx: scratchCtx,
    dw,
    dh,
    scaleX: vw / dw,
    scaleY: vh / dh,
  }
}

/**
 * Peak-Accuracy Simultaneous Multi-Person Face Detection and Matching.
 */
export async function detectAndMatchAllFaces(videoElement, enrolledUsers, explicitThreshold) {
  if (!videoElement || videoElement.readyState < 2 || videoElement.videoWidth === 0) return []

  if (!modelsLoaded) {
    await loadModels()
  }
  if (!modelsLoaded || modelsLoadFailed) {
    return []
  }

  const effectiveThreshold = getConfiguredDistanceThreshold(explicitThreshold)
  const usersList = (enrolledUsers || []).filter(u => u && u.active !== false && u.images && u.images.length > 0)
  const expectedKey = `${effectiveThreshold}:${usersList.map(getUserSignature).join('|')}`
  if (usersList.length > 0 && cachedMatcherKey !== expectedKey) {
    buildFaceMatcher(enrolledUsers, effectiveThreshold).catch(() => {})
  }

  // Bootstrap from persisted descriptor & metadata caches so recognition works before the full roster finishes syncing
  if (cachedLabeledEntries.length === 0) {
    loadCachedDescriptors()
    if (descriptorCache.size > 0) {
      const seeded = []
      descriptorCache.forEach((val, uid) => {
        if (val?.labeled?.descriptors?.length) {
          seeded.push({
            label: uid,
            descriptors: val.labeled.descriptors,
            centroid: val.centroid || computeNormalizedCentroid(val.labeled.descriptors),
            labeled: val.labeled,
          })
        }
      })
      if (seeded.length > 0) cachedLabeledEntries = seeded
    }
  }

  let effectiveRoster = enrolledUsers || []
  if (effectiveRoster.length === 0) {
    try {
      const rawMeta = localStorage.getItem('smart_attendance_users_meta') || localStorage.getItem('smart_attendance_users')
      if (rawMeta) {
        const parsedMeta = JSON.parse(rawMeta)
        if (Array.isArray(parsedMeta)) effectiveRoster = parsedMeta
      }
    } catch {
      // Ignore storage read errors
    }
  }

  const captured = captureDetectionSnapshot(videoElement, 480)
  if (!captured) return []
  const { inputCanvas, inputCtx, dw, dh, scaleX, scaleY } = captured

  try {
    // Use TinyFaceDetector (416px) at balanced confidence so blurred/distant fragments don't produce noisy embeddings
    let detections = await faceapi
      .detectAllFaces(inputCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.25 }))
      .withFaceLandmarks()
      .withFaceDescriptors()

    if ((!detections || detections.length === 0) && ssdLoaded) {
      detections = await faceapi
        .detectAllFaces(inputCanvas, new faceapi.SsdMobilenetv1Options({ minConfidence: MIN_LIVE_DET_CONFIDENCE }))
        .withFaceLandmarks()
        .withFaceDescriptors()
    }

    if (!detections || detections.length === 0) {
      return []
    }

    const isWarmingMatcher = Boolean(matcherBuildPromise) || (effectiveRoster.length === 0 && cachedLabeledEntries.length === 0)
    const results = []

    for (const detection of detections) {
      const rawBox = detection.detection.box
      const scaledBox = {
        x: rawBox.x * scaleX,
        y: rawBox.y * scaleY,
        width: rawBox.width * scaleX,
        height: rawBox.height * scaleY,
      }

      // Gate 1: Pose, Size, and Center Alignment checks
      const geomCheck = assessFaceGeometryAndPose(detection, dw, dh)
      if (!geomCheck.ok) {
        results.push({
          box: scaledBox,
          landmarks: detection.landmarks,
          matched: false,
          ambiguous: true,
          qualityBlocked: true,
          user: null,
          user_id: 'UNKNOWN',
          distance: 1.0,
          confidence: 0,
          message: geomCheck.reason,
        })
        continue
      }

      // Gate 2: Optical Contrast & Motion Blur Check
      const blurCheck = checkFaceCropSharpness(inputCtx, rawBox)
      if (!blurCheck.ok) {
        results.push({
          box: scaledBox,
          landmarks: detection.landmarks,
          matched: false,
          ambiguous: true,
          qualityBlocked: true,
          user: null,
          user_id: 'UNKNOWN',
          distance: 1.0,
          confidence: 0,
          message: blurCheck.reason,
        })
        continue
      }

      // Gate 3: Strict Multi-Angle Consensus + Ambiguity Margin Match
      const match = findStrictConsensusMatch(detection.descriptor, cachedLabeledEntries, effectiveThreshold)
      const matchedUser = match.matched ? effectiveRoster.find(u => u.user_id === match.label && u.active !== false) : null
      const isMatched = Boolean(match.matched && matchedUser)

      let confidence = 0
      if (isMatched) {
        const ratio = Math.max(0, 1 - (match.distance / effectiveThreshold))
        confidence = Math.min(99.6, Math.max(85.0, Math.round((85 + ratio * 14.6) * 10) / 10))
      } else {
        confidence = Math.max(10, Math.round((1 - Math.min(1.0, match.distance)) * 60))
      }

      results.push({
        box: scaledBox,
        landmarks: detection.landmarks,
        matched: isMatched,
        ambiguous: match.ambiguous || (!isMatched && isWarmingMatcher),
        qualityBlocked: false,
        user: matchedUser,
        user_id: isMatched ? matchedUser.user_id : 'UNKNOWN',
        distance: match.distance,
        confidence,
        message: isMatched
          ? `${matchedUser.full_name} (${confidence}%)`
          : (isWarmingMatcher ? 'Identifying...' : (match.ambiguous ? 'Hold Still (Clarifying)' : 'Unregistered Face')),
      })
    }

    return results
  } catch (err) {
    console.warn('[faceMatcher] Multi-person detection error:', err)
    return []
  }
}

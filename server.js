const http = require('http');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');

const { VEHICLES, getVehicleById } = require('./lib/vehicles');
const { getDb, saveDb, recordPilotResult, getSortedLeaderboard } = require('./lib/store');
const { registerUser, loginUser, authMiddleware, sanitizeUser } = require('./lib/auth');
const { parsePdfBuffer, generateQuestionsFromText } = require('./lib/pdfQuizEngine');
const { createRaceManager } = require('./lib/raceManager');

const PORT = Number(process.env.PORT) || 3000;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

const raceManager = createRaceManager(io);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isPdf =
      file.mimetype === 'application/pdf' ||
      String(file.originalname || '').toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      return cb(new Error('Only PDF documents (.pdf) up to 10MB are supported.'));
    }
    cb(null, true);
  },
});

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '4mb' }));
app.use(authMiddleware);

// Static assets (public/index.html, css/, js/)
app.use(express.static(path.join(__dirname, 'public')));

// Health telemetry endpoint (live backend metrics for Cloud Arch view)
app.get('/api/health', (req, res) => {
  const mem = process.memoryUsage();
  const db = getDb();
  res.json({
    status: 'OK',
    databaseProvider: 'MongoDB Atlas Ready',
    memoryMB: Math.max(1, Math.round(mem.heapUsed / (1024 * 1024))),
    rssMB: Math.max(1, Math.round(mem.rss / (1024 * 1024))),
    activeRooms: raceManager.getActiveRoomCount(),
    connectedClients: io.engine ? io.engine.clientsCount : 0,
    uptimeSeconds: Math.round(process.uptime()),
    totalQuizzes: db.quizzes.length,
    totalRaces: db.raceHistory.length,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/vehicles', (req, res) => {
  res.json({ vehicles: VEHICLES });
});

app.get('/api/rooms', (req, res) => {
  res.json({ rooms: raceManager.getPublicRooms() });
});

app.get('/api/quizzes', (req, res) => {
  const db = getDb();
  const quizzes = db.quizzes.map((q) => ({
    id: q.id,
    title: q.title,
    category: q.category || 'General',
    source: q.source || 'Sample',
    questionCount: q.questions.length,
    createdBy: q.createdBy || 'system',
    createdAt: q.createdAt,
  }));
  res.json({ quizzes });
});

app.get('/api/quizzes/:id', (req, res) => {
  const db = getDb();
  const quiz = db.quizzes.find((q) => q.id === req.params.id);
  if (!quiz) {
    return res.status(404).json({ error: 'Quiz not found.' });
  }
  return res.json({ quiz });
});

app.post('/api/quizzes', (req, res) => {
  try {
    const { title, category, questions, source } = req.body || {};
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      return res.status(400).json({ error: 'Quiz title is required.' });
    }
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'Add at least 1 question before saving.' });
    }

    const sanitizedQuestions = questions.map((q, idx) => {
      const prompt = String(q.prompt || '').trim();
      const options = Array.isArray(q.options)
        ? q.options.map((o) => String(o || '').trim()).slice(0, 4)
        : [];
      while (options.length < 4) options.push(`Option ${options.length + 1}`);
      const correctIndex = Math.min(3, Math.max(0, Number(q.correctIndex) || 0));
      if (!prompt) {
        throw new Error(`Question #${idx + 1} is missing a prompt.`);
      }
      return {
        id: q.id || `q-${Date.now()}-${idx}`,
        prompt,
        options,
        correctIndex,
        explanation: String(q.explanation || '').trim(),
      };
    });

    const db = getDb();
    const newQuiz = {
      id: `quiz-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: cleanTitle.slice(0, 90),
      category: String(category || 'PDF Document').trim().slice(0, 40),
      source: source || 'PDF',
      createdBy: req.user ? req.user.username : 'GuestPilot',
      createdAt: new Date().toISOString(),
      questions: sanitizedQuestions,
    };

    db.quizzes.unshift(newQuiz);
    saveDb();
    return res.status(201).json({ quiz: newQuiz });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete('/api/quizzes/:id', (req, res) => {
  const db = getDb();
  const idx = db.quizzes.findIndex((q) => q.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Quiz not found.' });
  }
  if (db.quizzes[idx].source === 'Sample') {
    return res.status(403).json({ error: 'Built-in sample quizzes cannot be deleted.' });
  }
  db.quizzes.splice(idx, 1);
  saveDb();
  return res.json({ ok: true });
});

// Real PDF Upload & Text Extraction + MCQ Generation
app.post('/api/pdfs/upload', (req, res) => {
  upload.single('pdf')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Upload failed.' });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'No PDF file received.' });
    }
    try {
      const parsed = await parsePdfBuffer(req.file.buffer, req.file.originalname);
      return res.json(parsed);
    } catch (parseErr) {
      return res.status(422).json({
        error: parseErr.message || 'Unable to extract readable text from this PDF.',
      });
    }
  });
});

app.post('/api/pdfs/generate-from-text', (req, res) => {
  const { text, title, count } = req.body || {};
  const raw = String(text || '').trim();
  if (raw.length < 40) {
    return res.status(400).json({ error: 'Provide at least 40 characters of lecture/notes text.' });
  }
  const questions = generateQuestionsFromText(raw, Math.min(20, Math.max(3, Number(count) || 10)));
  if (questions.length === 0) {
    return res.status(422).json({ error: 'Could not extract structured facts from that text. Try longer sentences.' });
  }
  return res.json({
    suggestedTitle: String(title || 'Custom Lecture Quiz').trim(),
    wordCount: raw.split(/\s+/).length,
    questions,
  });
});

// Leaderboard & Solo Race Submission
app.get('/api/leaderboard', (req, res) => {
  res.json({
    leaderboard: getSortedLeaderboard(),
    recentRaces: getDb().raceHistory.slice(0, 10),
  });
});

app.post('/api/races/solo', (req, res) => {
  const { username, vehicleId, pointsEarned, won, quizTitle } = req.body || {};
  const pilotName = req.user ? req.user.username : (username || 'GuestPilot');
  const updated = recordPilotResult({
    username: pilotName,
    vehicleId: getVehicleById(vehicleId).id,
    pointsEarned: Number(pointsEarned) || 0,
    won: Boolean(won),
    mode: 'solo',
    quizTitle: quizTitle || 'Solo Time Trial',
  });
  io.emit('leaderboard:updated');
  res.json({ pilot: updated, leaderboard: getSortedLeaderboard() });
});

// Auth routes
app.post('/api/auth/register', (req, res) => {
  try {
    const result = registerUser(req.body || {});
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const result = loginUser(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

app.get('/api/auth/me', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  return res.json({ user: req.user });
});

app.put('/api/auth/vehicle', (req, res) => {
  const vehicle = getVehicleById(req.body?.vehicleId);
  if (!req.user) {
    return res.json({ vehicleId: vehicle.id });
  }
  const db = getDb();
  const user = db.users.find((u) => u.id === req.user.id);
  if (user) {
    user.vehicleId = vehicle.id;
    const pilot = db.leaderboard.find(
      (p) => p.username.toLowerCase() === user.username.toLowerCase()
    );
    if (pilot) pilot.vehicleId = vehicle.id;
    saveDb();
  }
  return res.json({ user: user ? sanitizeUser(user) : req.user, vehicleId: vehicle.id });
});

server.listen(PORT, () => {
  console.log(`Quiz Racer Cloud server running on http://localhost:${PORT}`);
});

import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { initializeDatabase } from './db/connection.js';
import { makeProxyRouter, makeRegistryRouter, defaultProxyHandler } from './routes/registry.js';
import { listSourceProviders } from './providers/source/index.js';
import { listRegistryProviders } from './providers/registry/index.js';

dotenv.config();

const app: Express = express();
const PORT = process.env.PORT || 3001;

// Trust proxy for rate limiting and client IP detection
app.set('trust proxy', 1);

// Security: Apply helmet for secure HTTP headers
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// Security: Global rate limiter
const globalLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // 100 requests per windowMs
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(globalLimiter);

// Middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// CORS Configuration. Set CORS_ORIGIN to your web frontend (if any); the CLI
// talks to the proxy directly and is unaffected by CORS.
const corsOptions = {
  origin: (origin: string | undefined, callback: Function) => {
    const allowedOrigins = [
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      process.env.CORS_ORIGIN
    ].filter(Boolean);

    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 3600
};

app.use(cors(corsOptions));

// Request logging
app.use((req: Request, res: Response, next: NextFunction) => {
  console.log(`${req.method} ${req.path}`);
  next();
});

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// The package proxy. One mount per source provider (e.g. /github/owner:repo@ver),
// plus a prefix-less default that resolves `owner:repo@ver` through GitHub.
// Registered before the 404 handler; the default handler only claims refs
// shaped like `owner:repo` and otherwise falls through.
for (const provider of listSourceProviders()) {
  app.use(`/${provider.id}`, makeProxyRouter(provider.id));
}

// Package registries (e.g. /wally/scope:name@range). These always carry an
// explicit prefix — a bare `owner:repo` means a GitHub repo, never a registry
// package — so they never collide with the default handler below.
for (const provider of listRegistryProviders()) {
  app.use(`/${provider.id}`, makeRegistryRouter(provider.id));
}

app.get('/:ref', defaultProxyHandler);

// Error handling
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// 404 handler
app.use((req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' });
});

// Initialize and start server
async function startServer() {
  try {
    await initializeDatabase();
    app.listen(PORT, () => {
      console.log(`✓ Cealshell Proxy running on port ${PORT}`);
      console.log(`✓ Environment: ${process.env.NODE_ENV || 'development'}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

startServer();

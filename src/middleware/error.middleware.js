const { MulterError } = require("multer");
const publicMessage = require("../utils/publicMessage");

/**
 * GLOBAL ERROR MIDDLEWARE
 *
 * Must be registered LAST in app.js (after all routes).
 * Catches any error passed via next(err) or thrown inside an async
 * route handler (if you use a wrapper like express-async-errors,
 * or wrap your controllers in try/catch and call next(err)).
 *
 * Keeps error responses consistent and avoids leaking stack traces
 * to the client in production.
 */
function errorMiddleware(err, req, res, next) {
  console.error(err); // log full error for debugging (server-side only)

  // Multer's own messages ("File too large") are meant for the user.
  const isUploadError = err instanceof MulterError;
  const statusCode = err.statusCode || (isUploadError ? 400 : 500);
  const message = isUploadError ? err.message : publicMessage(err);

  res.status(statusCode).json({
    success: false,
    message,
    // Only include stack trace in development
    ...(process.env.NODE_ENV === "development" && { stack: err.stack }),
  });
}

module.exports = errorMiddleware;

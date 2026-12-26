const GENERIC_MESSAGE = "Something went wrong. Please try again.";

/**
 * The part of an error that is safe to show to a client.
 *
 * Errors we throw on purpose are an AppError, a plain Error, or carry a
 * statusCode. Anything else (Prisma, TypeError, network errors) can contain
 * queries, file paths or host names, so it is replaced by a generic message.
 */
function publicMessage(err) {
  const isIntentional = err?.statusCode || (err?.constructor === Error && !err.code);
  return (isIntentional && err.message) || GENERIC_MESSAGE;
}

module.exports = publicMessage;

const unknownEndpoint = (req, res) => {
  res.status(404).send({ error: "unknown endpoint" });
};

// Errors that reach here: a client error marked 4xx by middleware (a malformed JSON body) keeps
// its status and is logged as one line, because the error object carries the raw request body
// (on /login, a password); anything else is a 500, logged in full. The response never carries
// the internal message.
// Express tells an error handler by its four parameters, so `next` stays.
const errorHandler = (error, req, res, next) => {
  if (error.status >= 400 && error.status < 500) {
    console.log(`[http] client error status=${error.status} type=${error.type ?? "-"} ${req.method} ${req.originalUrl.split("?")[0]}`);
    return res.status(error.status).json({ error: "bad request" });
  }
  console.error("unhandled error:", error);
  res.status(500).json({ error: "internal server error" });
};

module.exports = {
  unknownEndpoint,
  errorHandler
};

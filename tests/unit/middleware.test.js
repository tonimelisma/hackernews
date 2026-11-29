const { unknownEndpoint, errorHandler } = require("../../util/middleware");

describe("middleware", () => {
  describe("unknownEndpoint", () => {
    // Validates: HN-010
    it("responds with 404 and error message", () => {
      const req = {};
      const res = {
        status: jest.fn().mockReturnThis(),
        send: jest.fn(),
      };
      const next = jest.fn();

      unknownEndpoint(req, res, next);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.send).toHaveBeenCalledWith({ error: "unknown endpoint" });
    });
  });

  describe("errorHandler", () => {
    // An internal error's message (SQL, file paths) is not the client's business.
    // Validates: HN-009
    it("responds 500 with a generic message, not the internal one", () => {
      jest.spyOn(console, "error").mockImplementation(() => {});

      const error = new Error("test error");
      const req = {};
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      errorHandler(error, req, res, next);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ error: "internal server error" });
      expect(next).not.toHaveBeenCalled();

      console.error.mockRestore();
    });

    // Body-parser and other middleware mark client errors with a 4xx status. Its
    // error carries the raw body, which on /login can hold a password: the log
    // gets one line with the status and type, never the error object.
    // Validates: HN-018, HN-083
    it("keeps a client error's 4xx status and logs one line without the body", () => {
      const errors = jest.spyOn(console, "error").mockImplementation(() => {});
      const logs = jest.spyOn(console, "log").mockImplementation(() => {});
      const error = Object.assign(new Error("Unexpected end of JSON input"), {
        status: 400, type: "entity.parse.failed", body: '{"username":"u","password":"hunter2',
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      errorHandler(error, { method: "POST", originalUrl: "/api/v1/login?x=1" }, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: "bad request" });
      expect(errors).not.toHaveBeenCalled();
      expect(logs.mock.calls).toEqual([["[http] client error status=400 type=entity.parse.failed POST /api/v1/login"]]);
      errors.mockRestore();
      logs.mockRestore();
    });

    // Validates: HN-009
    it("logs the error to console", () => {
      const consoleSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const error = new Error("logged error");
      const req = {};
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();

      errorHandler(error, req, res, next);

      expect(consoleSpy).toHaveBeenCalledWith("unhandled error:", error);

      consoleSpy.mockRestore();
    });
  });
});

// Shared helpers for MCP tool handlers.
export function json(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function fail(message) {
  return { content: [{ type: 'text', text: String(message) }], isError: true };
}

// Wrap a handler so thrown errors become MCP tool errors instead of protocol
// failures. Every tool keeps its declared output shape on success.
export function safe(handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      return fail(message);
    }
  };
}

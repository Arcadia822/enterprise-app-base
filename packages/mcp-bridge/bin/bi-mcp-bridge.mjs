#!/usr/bin/env node
// Backward-compatible CLI alias forwarding to the neutral app-mcp-bridge entrypoint.
await import('./app-mcp-bridge.mjs');

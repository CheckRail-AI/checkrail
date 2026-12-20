//! Outbound WebSocket tunnel to cloud gateway for stdio and credentialed HTTP MCP (task 08 phase 2).
//!
//! ponytail: unary JSON-RPC request/response over `{type:"rpc"}` messages; the
//! gateway SDK ingress buffers per-call while this tunnel path stays unary.
//! Upgrade path: framed streaming when upstream SDK clients require it.

mod client;

pub use client::TunnelManager;

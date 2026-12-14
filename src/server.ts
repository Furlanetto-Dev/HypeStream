/**
 * `@furlanetto/hypestream/server`
 *
 * Zero-dependency WebSocket relay server with zero-copy fan-out, Dynacast 0-viewer pausing,
 * per-viewer L1T2/L1T3 temporal layer shedding, live viewer↔publisher codec negotiation, and
 * plug-and-play adapters for Bun and Node.js (`ws`).
 */

import {
  attachNodeWebSocketRelay,
  type NodeIncomingRequestLike,
  type NodeRelayOptions,
  type NodeWebSocketLike,
  type NodeWebSocketServerLike,
} from "@/adapters/node";
import {
  createBunRelayHandler,
  type BunRelayHandler,
  type BunRelayOptions,
  type BunServerWebSocketLike,
  type BunUpgradeServer,
  type RelayClientIdentity,
} from "@/adapters/bun";
import {
  MAX_RELAY_PACKET,
  ScreenRelay,
  SHED_T1_BYTES,
  SHED_T2_BYTES,
  SKIP_ALL_BYTES,
  type RelayMetrics,
  type RelaySocket,
} from "@/relay";

export {
  attachNodeWebSocketRelay,
  createBunRelayHandler,
  MAX_RELAY_PACKET,
  ScreenRelay,
  SHED_T1_BYTES,
  SHED_T2_BYTES,
  SKIP_ALL_BYTES,
};

export type {
  BunRelayHandler,
  BunRelayOptions,
  BunServerWebSocketLike,
  BunUpgradeServer,
  NodeIncomingRequestLike,
  NodeRelayOptions,
  NodeWebSocketLike,
  NodeWebSocketServerLike,
  RelayClientIdentity,
  RelayMetrics,
  RelaySocket,
};

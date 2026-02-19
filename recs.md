  Main Loop: WebSocket Instead of Polling                                                                                                                                                                           
                                                                                                                                                                                                                    
  Subscribe to tm.event='NewBlock' over WebSocket — fires exactly once per block, eliminates the getLatestBlock() round trip, and removes the need for the block dedup check in state:                              

  for await (const event of stream) {                                                                                                                                                                               
    await runArbitrageLogic(event.header.height);                                                                                                                                                                   
  }
                                                                                                                                                                                                                    
  With a reconnect wrapper around it for production resilience.                                                                                                                                                     
                                                                                                                                                                                                                    
  ---                                                                                                                                                                                                               
  Biggest Issues in the Current Code                                                                                                                                                                                
                                                                                                                                                                                                                    
  1. Cooldown guard is broken (line 262) — now.getTime() - results.lastFailure < 0 is always false. The 10-min cooldown never fires. Fix: results.lastFailure > 0 && now.getTime() - results.lastFailure <
  COOLDOWN_MS
  2. fs.writeFileSync blocks the event loop on every iteration — appears 6+ times. Move to in-memory state, flush only on SIGINT/SIGTERM or every N blocks
  3. No execution lock — if the runner triggers main() while tx.broadcast is still in-flight (up to 60s), two concurrent executions can queue up with stale data. A simple isExecuting flag prevents this
  4. Single RPC with no failover — one bad response aborts the iteration

  ---
  Architecture Recommendation

  src/
    index.ts       - WS loop, process lifecycle
    config.ts      - Env parsing, typed config
    state.ts       - In-memory state + flush on shutdown
    query.ts       - Pool fetching, response parsing
    math.ts        - cppm, cppm3, computeBaseIn (already clean)
    opportunity.ts - Path selection, profit check
    execute.ts     - Tx construction, broadcast, retry
    logger.ts      - Structured logging

  Your math is already the right approach — the closed-form computeBaseIn is algorithmically better than the binary search approach used by Osmosis ProtoRev. No changes needed there.

  The best open-source reference for your exact use case is White Whale Bots — TypeScript, Cosmos, flash-loan arbitrage, multi-DEX.

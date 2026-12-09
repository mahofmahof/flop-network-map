# FLOP Testnet — Validator & Decentralization Map

Interactive geographic and hosting-provider decentralization map for the [FLOP Network](https://flop.finance) Testnet.

Data is aggregated strictly from public sources:
- Public operator applications on [flop-labs/network](https://github.com/flop-labs/network)
- Live active validator stats on [testnet.flopscan.io](https://testnet.flopscan.io/validators)
- On-chain `session.validators()` and `identity.identityOf` via `wss://testnet.flop.network`

## Refresh Dataset

```bash
npm install @polkadot/api
node scripts/collect_data.mjs
```

## License

MIT

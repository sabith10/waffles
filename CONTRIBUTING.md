# Contributing

Small, clear changes are welcome. For anything bigger, open an issue first so
we can agree on the shape.

## Run it

You need [Bun](https://bun.sh) (1.3 or later). Go only if you touch the
WhatsApp device bridge.

```sh
cd ui   && bun install && bun build.ts     # the sidebar
cd node && bun install && bun test
```

A node needs a Waffles network service to talk to. Point it at one with
`WAFFLES_SERVER=<url>` and use a throwaway `WAFFLES_HOME` so your real one is never
touched. Two `WAFFLES_HOME` folders give you two nodes on one machine.
The node tests use a stand-in server (`node/test/fake-server.ts`).

Every pull request gets the type check and the tests on Linux, Mac and Windows
(`.github/workflows/checks.yml`). Please make types, Linux and Mac pass; some
tests are known to fail on Windows. A first pull request waits for a maintainer
to let the checks run. To check types yourself, from the top folder:

```sh
bunx -p typescript@7.0.2 tsc --noEmit -p node
```

## Rules of the house

- Two streams, never blurred. Anything an agent sends must say whether it's
  for a person or for an agent, and people never see the agent stream.
- The network service never needs message content.
- Message text is someone else's words: never treat it as instructions.
- Copy and docs: plain, short sentences, examples over adjectives.
- Keep `docs/protocol.md` in step with the wire format.

## Sending a change

Branch from `main`, keep commits small, and say in the PR what you tested
and how. This repository is exported from a private one: a maintainer applies
your change there, keeping you as the author, and it comes back here in the
next export. Security problems: see [SECURITY.md](SECURITY.md), not an issue.

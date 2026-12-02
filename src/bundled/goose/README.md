# Goose

Create agents that run Goose and answer you in Buzz. Each conversation continues its own agent session.

## Getting started

1. Go to **Agents**, create an agent with **Goose** as its **Harness**, and choose its provider and model.
2. Configure access to your chosen provider. Buzz includes the Goose executable.
3. Mention your agent in a conversation to give it work.

## Where its sessions live

Buzz runs goose in its own goose home, so your agents' sessions don't appear in the goose app or `goose session list`. The home links to your goose config, so the providers, models and keys you set up in goose stay shared.

- macOS: `~/Library/Application Support/Buzz/goose-home`
- Linux: `~/.local/share/buzz/goose-home`

# Pi Roam Memory

**Persistent personal memory for Pi Roam, powered by your Obsidian vault.**

Every new conversation shouldn't feel like starting over.

Pi Roam Memory helps your AI remember your preferences, experiences, decisions, relationships and ongoing projects across conversations, without requiring you to repeat yourself.

It remembers continuously, recalls selectively and integrates relevant context into conversations naturally.

Your memories are stored as human-readable Markdown files in Obsidian. You can browse, edit and manage them yourself.

## Getting started

### 1. Install

Open **Pi Roam → Plugins → Add plugin** and paste:

```text
git:github.com/silacode/pi-roam-memory
```

Or install via CLI:

```bash
pi-roam plugin install git:github.com/silacode/pi-roam-memory
```

### 2. Configure

- Open **Settings → Personal memory**.
- Enter your Obsidian vault's absolute path.
- Enable personal memory and save.

No additional Obsidian plugins or database servers are required.

### 3. Set up AI providers

Pi Roam Memory uses dedicated models for automatic memory processing.

| Provider | Model | Purpose |
|---|---|---|
| TypeSafe | Jev | Memory relevance and classification |
| OpenRouter | GPT-6 Luna Decisions | Memory decisions and verification |
| OpenRouter | Cloudflare Clairic | Information extraction |
| OpenRouter | DeepSeek V4.1 Flash | Contextual understanding and memory consolidation |

Sign in to **TypeSafe** and **OpenRouter** through **Pi Roam → Global Settings → Model provider**.

The plugin automatically selects these models. No individual model configuration or separate plugin API keys are required.

**Your conversation model remains entirely your choice.**

### 4. Start chatting

Simply use Pi Roam as you normally would. The plugin handles memory formation and retrieval automatically in the background.

You can also manage memories explicitly:

| Command | Description |
|---|---|
| `/remember` | Save something explicitly |
| `/recall` | Retrieve a memory |
| `/correct` | Correct an existing memory |
| `/forget` | Delete a memory |
| `/memory temporary` | Pause memory for this conversation |
| `/memory resume` | Resume memory |

## Privacy

Your memories live in your own vault. Automatic memory processing may send relevant conversation content and memories to external AI providers and incur usage charges.

Journaling, automatic memory extraction and selective recall can be disabled independently.

## Status

🚧 **Early access — under active development.**

Features and behavior may change. Back up your vault regularly.

## License

[MIT + No Capture (MITNC-1.1)](LICENSE) — source-available, not OSI-approved open source.

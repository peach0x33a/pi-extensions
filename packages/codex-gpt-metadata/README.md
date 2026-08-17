# pi-codex-gpt-metadata

Shared Codex GPT model metadata used by Pi extensions in this repository.

This package contains no Pi extension entry point and performs no provider registration. It allows `pi-autofill-model-metadata` and `pi-gpt-enhance` to share one model catalog without either extension depending on the other.

```ts
import { codexSourceModel, resolveCodexModel } from "pi-codex-gpt-metadata";
```

The catalog is mirrored from the OpenAI Codex models manager. The `gpt-5.6-sol[1m]` entry denotes Codex's 1M-context Sol variant; the `[1m]` suffix is part of the model ID and must be preserved in Pi mappings. See the consuming extension documentation for source revision and compatibility details.

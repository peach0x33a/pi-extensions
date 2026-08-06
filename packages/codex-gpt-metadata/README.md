# pi-codex-gpt-metadata

Shared Codex GPT model metadata used by Pi extensions in this repository.

This package contains no Pi extension entry point and performs no provider registration. It allows `pi-autofill-model-metadata` and `pi-gpt-enhance` to share one model catalog without either extension depending on the other.

```ts
import { codexSourceModel, resolveCodexModel } from "pi-codex-gpt-metadata";
```

The catalog is mirrored from the OpenAI Codex models manager. See the consuming extension documentation for source revision and compatibility details.

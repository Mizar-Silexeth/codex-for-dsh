# Third-party notices

## Adapted AX diff

`ax-diff.js` is adapted from `dsh-claude-cua` `src/diff.js`:

- Project: `claude-code-dsh-migration/dsh-claude-cua`
- Source: `src/diff.js`
- Copyright: © 2026 dsh-claude-cua contributors
- License: MIT

The adaptation adds module documentation and keeps the original bounded LCS line-diff approach. The upstream copyright notice and MIT license are reproduced below.

```text
MIT License

Copyright (c) 2026 dsh-claude-cua contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime dependencies

This bundle depends on DeepSeek Harness packages at runtime, including `@deepseek-ai/dsh-cua`, `@deepseek-ai/dsh-computer-use`, `@deepseek-ai/dsh-tools`, and `@deepseek-ai/dsh-attachment`. Those packages retain their own licenses.

The integration-test native helper is a deterministic test fixture written for this bundle. It never reads or controls the desktop.

# Pinned reference sources

The source manifest pins GVS5H v2 and the bundled v1 snapshot. It records the exact source bytes used by the Python oracle and identifies the published grader corrections. See the [source-to-test map](../docs/parity.md).

## Reproduce the offline oracle

Run these commands from the repository root. The first command fetches selected SHA-256-verified files into `runs/reference/<commit>/`. The second executes the original Python source with scripted model replies and sample process results and checks the committed fixture.

```sh
uv run --python 3.12.16 python scripts/fetch-reference.py
uv run --offline --python 3.12.16 python scripts/upstream-oracle.py --check
```

For a local clone, append `--from-checkout /path/to/GVS5H` to the fetch command. It reads the pinned Git objects, so dirty working-tree files have no effect. The oracle itself requires only the Python standard library. Use `--source /path/to/GVS5H` to run against an existing checkout whose source files match the pinned hashes, `--case repair` to emit one case to stdout, or `--output tests/fixtures/reference/oracle.json` to regenerate the complete fixture explicitly.

The harness calls the original `build_code_prompt`, `multiagent_solve` or `single_solve`, and LiveCodeBench `extract_code`. It intercepts logical chat and sample process execution. Every request message is captured as sent, including role, ordering and whitespace. The canned process stub hands Python output, exit status or timeout to the source comparator, which calculates the verdict and feedback. The oracle performs zero paid calls and executes zero candidate programs. Independent sandbox tests exercise real execution isolation. The expected records omit absolute workspace paths and wall-clock transcript timestamps. They retain ledger bytes, pre/post-transition content hashes, source decisions, verification details, returned raw text and extracted submission.

## Historical OpenRouter wire oracle

```sh
uv run --offline --python 3.12.16 python scripts/upstream-oracle.py --transport --check
```

This check runs the original OpenRouter transport with synthetic credentials and mocked HTTP responses. It preserves each serialized payload, headers, timeout and retry delay. Regenerate its fixture with `--transport --output tests/fixtures/reference/openrouter-wire.json`. This checks the historical helper. Production endpoint capability requires a separate live test.

## License

The GVS5H prompt content in generated fixtures comes from MIT-licensed code by Persis Capital Inc. The remaining upstream source files are acquired using the manifest. The paper is credited to Victor Gao, Vida Khosrowshahi, Ali Khosrowshahi, Xihao Sun, Juhyun Lee and Simon (Sang Won) Lee, *Zero-Shot Self-Orchestration with Ledger-Based Control Improves Coding in Language Models* (2026). The upstream paper, figures and runs are CC BY 4.0 subject to the exceptions in the notice. Fixture problems are synthetic. [GVS5H notice](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/NOTICE.md) · [LiveCodeBench fork notice](https://github.com/slee-persis/GVS5H/blob/40ec3d29a809e0c0a64a4f360fae3085d8f2464f/codebase/livecodebench/NOTICE.md)

```text
MIT License

Copyright (c) 2026 Persis Capital Inc.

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

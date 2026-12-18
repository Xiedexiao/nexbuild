# Vendored components: react-bits

`src/vendor/react-bits/` contains components vendored from the [react-bits](https://github.com/DavidHDev/react-bits)
component library (local source checkout: `/home/xiedexiao/code/react-bits`, `src/ts-default/` TypeScript variants),
vendored on 2026-09-17 as part of the NexBuild platform-web product, which the license explicitly permits.

## Vendored components

| File | Upstream source | Dependencies |
| --- | --- | --- |
| `src/vendor/react-bits/ClickSpark.tsx` | `src/ts-default/Animations/ClickSpark/ClickSpark.tsx` | react |
| `src/vendor/react-bits/DecryptedText.tsx` | `src/ts-default/TextAnimations/DecryptedText/DecryptedText.tsx` | react, motion |
| `src/vendor/react-bits/CountUp.tsx` | `src/ts-default/TextAnimations/CountUp/CountUp.tsx` | react, motion |
| `src/vendor/react-bits/Aurora.tsx` + `Aurora.css` | `src/ts-default/Backgrounds/Aurora/` | react, ogl |

Modifications vs upstream (logic untouched):

- One-line attribution header added to every vendored file.
- Formatting normalized to repo Biome style (tabs, double quotes, line width 120).
- Type-only React imports converted to named `import { type ... }` form for `verbatim`-safe strict TypeScript.
- `parseInt(x)` → `Number.parseInt(x, 10)` in `CountUp.tsx` (lint).
- `biome-ignore` suppression comments where upstream intentionally deviates from repo lint rules
  (hook dependency arrays, array-index keys on static per-character spans, decorative click overlay).

## License (as shipped in the react-bits repository LICENSE.md)

MIT + Commons Clause License Condition v1.0

Copyright (c) 2026 David Haz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, and distribute the Software **as part of an application, website, or product**, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

### Commons Clause Restriction

You may use this Software, including for any commercial purpose, **so long as you do not sell, sublicense, or redistribute the components themselves-whether alone, in a bundle, or as a ported version.**

### No Warranty

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

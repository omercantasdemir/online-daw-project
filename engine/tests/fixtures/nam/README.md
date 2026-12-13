Test models for the NAM loader.

- `wavenet.nam`, `lstm.nam`: example models from NeuralAmpModelerCore
  (https://github.com/sdatkinson/NeuralAmpModelerCore, MIT licence, `example_models/`).
- `gated.nam`: random weights, a gated two-array WaveNet.
- `expected.json`: `input` (0.1 s of sines at 48 kHz) and each model's output computed by a separate
  whole-signal reference implementation of the same maths.

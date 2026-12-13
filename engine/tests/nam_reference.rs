//! The NAM runner against outputs computed by an independent reference implementation.

use daw_engine::nam::{ModelSpec, NamRunner};
use std::sync::Arc;

#[test]
fn models_match_the_reference() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/nam");
    let expected: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("expected.json")).unwrap()).unwrap();
    let input: Vec<f32> = expected["input"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_f64().unwrap() as f32)
        .collect();
    for name in ["wavenet", "lstm", "gated"] {
        let spec = Arc::new(
            ModelSpec::parse(&std::fs::read_to_string(dir.join(format!("{name}.nam"))).unwrap())
                .unwrap(),
        );
        let mut r = NamRunner::new(spec);
        let mut x = input.clone();
        // Odd block sizes, like a real device.
        for chunk in x.chunks_mut(173) {
            r.process(chunk);
        }
        let want: Vec<f32> = expected[name]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap() as f32)
            .collect();
        let peak = want.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        let err = x
            .iter()
            .zip(&want)
            .fold(0.0f32, |m, (a, b)| m.max((a - b).abs()));
        assert!(err <= peak * 1e-4, "{name}: max error {err} (peak {peak})");
    }
}

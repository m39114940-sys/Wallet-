# Phone Mining

## Resource policy
- Thresholds for temperature, battery, CPU and memory are configurable.
- Grace period and backoff are applied by the supervisor.
- Workers pause and resume with a saved checkpoint (height, nonce range, template hash).

## Resume
- A paused worker stores its checkpoint.
- Resume restores the same checkpoint.

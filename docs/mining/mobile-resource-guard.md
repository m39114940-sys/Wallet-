# Mobile resource guard

The mining supervisor pauses and resumes mining on phones and browsers, because phone resources are limited.

Limits:
- thermal state
- battery level
- CPU load
- free memory

When a limit is exceeded, mining pauses and saves the job checkpoint.
When resources recover, mining resumes the same job.

The adapters that read these limits are injectable, so tests can simulate a hot phone or a low battery without real hardware.

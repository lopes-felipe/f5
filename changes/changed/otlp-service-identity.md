- Exported traces and metrics always appear under the `f5-server` service in the `f5` namespace,
  even if you set a different service name or namespace in `OTEL_RESOURCE_ATTRIBUTES`.
  Custom resource labels such as `host.name` still work.

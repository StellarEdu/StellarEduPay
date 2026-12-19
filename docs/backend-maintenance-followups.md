# Backend maintenance follow-ups

- Grafana panels should use exported backend metrics only; several requested queue and price-feed series still need instrumentation.
- Centralize environment parsing and reject invalid values before service startup.
- Split the identified large controllers/services by domain ownership before adding further behavior.

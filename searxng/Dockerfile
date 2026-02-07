FROM searxng/searxng:latest

# Pre-create /etc/searxng with correct ownership so entrypoint doesn't need to chown
RUN mkdir -p /etc/searxng && chown -R searxng:searxng /etc/searxng

# Copy settings and limiter config
COPY --chown=searxng:searxng settings.yml /etc/searxng/settings.yml
COPY --chown=searxng:searxng limiter.toml /etc/searxng/limiter.toml

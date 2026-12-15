# The Factory Slack server. No dependencies beyond Node itself.
FROM node:24-alpine
WORKDIR /app
COPY server.mjs route.mjs store.mjs ./
USER node
ENV PORT=8080 SLACK_DATABASE=/data/slack.db
EXPOSE 8080
CMD ["node", "server.mjs"]

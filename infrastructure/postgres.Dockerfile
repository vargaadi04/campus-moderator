FROM postgres:18-alpine
# Keep the upstream entrypoint's privilege drop using Alpine's equivalent.
RUN apk add --no-cache su-exec \
    && sed -i 's/exec gosu postgres /exec su-exec postgres /' \
        /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-ensure-initdb.sh \
    && rm /usr/local/bin/gosu

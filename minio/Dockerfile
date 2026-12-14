# MinIO Community Edition is distributed as source.
FROM golang:1.25-alpine AS go-build
ENV CGO_ENABLED=0

FROM go-build AS server-build
RUN go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z

FROM go-build AS client-build
RUN go install github.com/minio/mc@RELEASE.2025-08-13T08-35-41Z

FROM alpine:3.23 AS runtime
RUN apk add --no-cache ca-certificates

FROM runtime AS server
COPY --from=server-build /go/bin/minio /usr/local/bin/minio
ENTRYPOINT ["minio"]

FROM runtime AS client
COPY --from=client-build /go/bin/mc /usr/local/bin/mc
ENTRYPOINT ["mc"]

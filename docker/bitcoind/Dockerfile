# Bitcoin Core for local regtest (and later signet, CHAIN-10).
# Base image and Bitcoin Core release are pinned (cutoff: 5 June 2026).
FROM debian:bookworm-20250428-slim@sha256:4b50eb66f977b4062683ff434ef18ac191da862dbe966961bc11990cf5791a8d

# Release metadata (DATA-14): docker/release.py and the release workflow pass these.
ARG VERSION=1.0.1
ARG REVISION=unknown
ARG SOURCE=https://github.com/Ahmetdoesreal/SpecialTopics
LABEL org.opencontainers.image.title="campus-tickets/bitcoind" \
      org.opencontainers.image.description="Bitcoin Core 29.0 for the Campus Tickets regtest stack" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE}"

ARG BITCOIN_VERSION=29.0
# SHA256 of bitcoin-29.0-x86_64-linux-gnu.tar.gz from bitcoincore.org SHA256SUMS
ARG BITCOIN_SHA256=a681e4f6ce524c338a105f214613605bac6c33d58c31dc5135bbc02bc458bb6c

ADD --checksum=sha256:${BITCOIN_SHA256} \
    https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}/bitcoin-${BITCOIN_VERSION}-x86_64-linux-gnu.tar.gz \
    /tmp/bitcoin.tar.gz

RUN tar -xzf /tmp/bitcoin.tar.gz -C /tmp \
 && install -m 0755 /tmp/bitcoin-${BITCOIN_VERSION}/bin/bitcoind /tmp/bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli /usr/local/bin/ \
 && rm -rf /tmp/bitcoin.tar.gz /tmp/bitcoin-${BITCOIN_VERSION} \
 && useradd --system --create-home --home-dir /home/bitcoin bitcoin \
 && mkdir -p /home/bitcoin/.bitcoin \
 && chown -R bitcoin:bitcoin /home/bitcoin

USER bitcoin
VOLUME ["/home/bitcoin/.bitcoin"]
EXPOSE 18443 18444

ENTRYPOINT ["bitcoind"]
CMD ["-regtest", "-printtoconsole"]

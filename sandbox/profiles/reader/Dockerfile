ARG BASE_IMAGE=agent-sandbox:latest
FROM ${BASE_IMAGE}

LABEL agent-sandbox.profile="reader"

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
      # General purpose
      python3 \
      python-is-python3 \
      file \
      # PDF
      poppler-utils \
      poppler-data \
      python3-pymupdf \
      python3-fitz \
      python3-pypdf \
      qpdf \
      # EPUB and HTML
      unzip \
      pandoc \
      python3-ebooklib \
      python3-bs4 \
      python3-lxml \
      python3-html5lib \
      libxml2-utils \
      # Images
      imagemagick \
      python3-pil \
      # Fonts
      fonts-dejavu-core \
      fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

USER agent

RUN set -eu; \
    for cmd in pdfinfo pdftotext pdftoppm pdfimages \
               qpdf unzip pandoc xmllint magick \
               python3 file; do \
        command -v "$cmd" >/dev/null; \
    done; \
    python3 -c "import pymupdf, fitz, pypdf, ebooklib, bs4, lxml, html5lib, PIL"

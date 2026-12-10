# Immich AI stack

From the fork root, run `./ai-stack/setup-ai-stack.sh` to build the fork and start Immich with the CPU BGE-M3 embedding server. The installer downloads `bge-m3-Q8_0.gguf` under `llm-models/embed`; use `--models-dir DIR` to change the location. Use `--dry-run` to preview the commands.

PDF extraction, OCR, and the embedding service do not require a vision model. Existing interpretation records are retained.

## Optional image interpretation

Serve a vision-capable model separately on an OpenAI-compatible endpoint. Put its settings in the fork root's `.env` and rerun the installer:

```dotenv
IMMICH_AI_IMAGE_INTERPRETATION_ENABLED=true
IMMICH_AI_IMAGE_INTERPRETATION_URL=https://vision.example.net/v1
IMMICH_AI_IMAGE_INTERPRETATION_MODEL=your-provider-model-id
IMMICH_AI_IMAGE_INTERPRETATION_QUANT=unspecified
IMMICH_AI_IMAGE_INTERPRETATION_CONCURRENCY=1
```

Add `IMMICH_AI_IMAGE_INTERPRETATION_API_KEY` if the endpoint requires authentication. The URL must be reachable from the Immich container. The endpoint receives preview images, so configure only a provider you trust. The installer does not download or launch a vision model.

Use `--uninstall` to remove the embedding container without deleting its model or Immich data. If upgrading an old installation, remove the old vision container separately if it is still present.

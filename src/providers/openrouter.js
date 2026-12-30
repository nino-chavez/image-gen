/**
 * OpenRouter Image Provider
 * Supports multiple models via OpenRouter API (Gemini, Flux, DALL-E, etc.)
 */

import OpenAI from 'openai';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BaseImageProvider } from './base.js';

export const DEFAULT_MODEL = 'gpt-image-2';

const MODELS = {
  'gpt-image-2': 'openai/gpt-image-2',
  'gemini-flash': 'google/gemini-2.5-flash-image',
  'gemini-pro': 'google/gemini-3-pro-image',
  'flux-schnell': 'black-forest-labs/flux-schnell',
  'flux-pro': 'black-forest-labs/flux.2-pro',
  'flux-max': 'black-forest-labs/flux.2-max',
  'dall-e-3': 'openai/dall-e-3',
  'gpt-image': 'openai/gpt-5-image',
};

export class OpenRouterProvider extends BaseImageProvider {
  constructor(config = {}) {
    super(config);
    this.name = 'openrouter';
    this.apiKey = config.apiKey || process.env.OPENROUTER_API_KEY;
    this.model = MODELS[config.model] || config.model || MODELS[DEFAULT_MODEL];
    // Only request supported ratios. Sharp still handles the exact output dimensions.
    this.aspectRatio = ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16', '21:9',
      '4:5', '5:4', '2:1', '1:2', '3:1', '1:3'].find(ratio => {
      const [w, h] = ratio.split(':');
      return config.width > 0 && config.height > 0 && config.width * h === config.height * w;
    });
    this.referer = config.referer || 'https://github.com/nino-tools/image-gen';
    this.siteName = config.siteName || 'Image Generator';
    this.usageFile = config.usageFile ?? (process.env.IMAGE_GEN_USAGE_FILE || join(
      process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
      'image-gen', 'usage.jsonl'
    ));

    if (this.apiKey) {
      this.client = new OpenAI({
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: this.apiKey,
        defaultHeaders: {
          'HTTP-Referer': this.referer,
          'X-Title': this.siteName,
        },
      });
    }
  }

  async isAvailable() {
    return !!this.apiKey;
  }

  getCapabilities() {
    return {
      maxWidth: 2048,
      maxHeight: 2048,
      supportedFormats: ['png', 'webp', 'jpeg'],
      supportsNegativePrompt: true,
      supportsStylePresets: false,
      models: Object.keys(MODELS),
    };
  }

  /**
   * Extract image data from various response formats
   */
  extractImageData(message) {
    // Format 1: message.images array (OpenRouter/Gemini format)
    if (message?.images && Array.isArray(message.images) && message.images.length > 0) {
      const imageData = message.images[0];

      // OpenRouter: { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
      if (imageData?.image_url?.url) {
        return this.decodeBase64Url(imageData.image_url.url);
      }
      // Direct string
      if (typeof imageData === 'string') {
        return this.decodeBase64Url(imageData);
      }
      // Direct url property
      if (imageData?.url) {
        return this.decodeBase64Url(imageData.url);
      }
      // b64_json format
      if (imageData?.b64_json) {
        return Buffer.from(imageData.b64_json, 'base64');
      }
    }

    // Format 2: message.content array with image parts
    if (message?.content && Array.isArray(message.content)) {
      for (const part of message.content) {
        // image_url type
        if (part.type === 'image_url' && part.image_url?.url) {
          return this.decodeBase64Url(part.image_url.url);
        }
        // inline_data format (Gemini native)
        if (part.inline_data?.data) {
          return Buffer.from(part.inline_data.data, 'base64');
        }
      }
    }

    return null;
  }

  decodeBase64Url(url) {
    const base64Data = url.replace(/^data:image\/\w+;base64,/, '');
    return Buffer.from(base64Data, 'base64');
  }

  async recordUsage(response) {
    if (this.usageFile === false) return;

    // Missing or malformed accounting is unknown; a reported zero stays zero.
    const numberOrNull = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value : null;
    const usage = response.usage;
    const cost = numberOrNull(usage?.cost);
    const record = {
      recorded_at: new Date().toISOString(),
      provider: this.name,
      request_id: response.id ?? null,
      model: response.model || this.model,
      cost,
      cost_status: cost === null ? 'unknown' : 'reported',
      cost_unit: 'OpenRouter credits',
      prompt_tokens: numberOrNull(usage?.prompt_tokens),
      completion_tokens: numberOrNull(usage?.completion_tokens),
      total_tokens: numberOrNull(usage?.total_tokens),
    };

    try {
      await mkdir(dirname(this.usageFile), { recursive: true, mode: 0o700 });
      await appendFile(this.usageFile, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch (error) {
      // A local log failure must not discard an already-paid image or trigger a retry.
      console.warn(`Image-gen could not record usage at ${this.usageFile} (${error.code || 'write failed'}).`);
    }
  }

  async generate(prompt, options = {}) {
    if (!this.client) {
      throw new Error('OpenRouter API key not configured');
    }

    let images = [];
    const refs = options.referenceImages || (options.referenceImage ? [options.referenceImage] : []);
    if (refs.length) {
      const fs = await import('fs');
      images = refs.map((ref) => {
        const base64 = fs.readFileSync(ref).toString('base64');
        const ext = ref.split('.').pop().toLowerCase();
        const mimeType = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } };
      });
    }

    if (this.model === MODELS['gpt-image-2']) {
      const response = await this.client.images.generate({
        model: this.model,
        prompt,
        n: 1,
        response_format: 'b64_json',
        ...(this.aspectRatio && { aspect_ratio: this.aspectRatio }),
        ...(images.length && { input_references: images }),
      }, { maxRetries: 0 });
      await this.recordUsage(response);
      const encoded = response.data?.[0]?.b64_json;
      if (!encoded) throw new Error('No image found in OpenRouter Images response');
      return Buffer.from(encoded, 'base64');
    }

    const content = images.length ? [...images, { type: 'text', text: prompt }] : prompt;
    const response = await this.client.chat.completions.create({
      model: this.model,
      modalities: ['text', 'image'],
      messages: [
        {
          role: 'user',
          content,
        },
      ],
    });

    // Record completed requests even if image extraction subsequently fails.
    await this.recordUsage(response);

    const message = response.choices?.[0]?.message;
    const imageBuffer = this.extractImageData(message);

    if (!imageBuffer) {
      const keys = Object.keys(message || {}).join(', ');
      throw new Error(`No image found in response. Message keys: ${keys}`);
    }

    return imageBuffer;
  }
}

export const AVAILABLE_MODELS = MODELS;

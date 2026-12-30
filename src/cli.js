#!/usr/bin/env node
/**
 * Image Generation CLI
 * Command-line interface for AI image generation
 */

import { DEFAULT_MODEL } from './providers/openrouter.js';
import { program } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import fs from 'fs';
import path from 'path';
import { createGenerator } from './generator.js';
import { listStyleSystems, getStyleSystem } from './styles/index.js';
import { AVAILABLE_MODELS } from './providers/index.js';
import { HtmlProvider, TEMP_RENDER_PREFIX } from './providers/html.js';
import { optimizeAndSave } from './utils/optimizer.js';
import { renderTemplateFile, listTemplates, loadData } from './templates/engine.js';
// qr-generator is imported lazily inside the `qr` action: it pulls in `canvas`,
// whose bundled libgio collides with sharp's libvips and prints an objc
// duplicate-class warning on every command that loads it.

// Load .env if present
import dotenv from 'dotenv';
dotenv.config();

program
  .name('image-gen')
  .description('AI-powered image generation tool')
  .version('1.0.0');

// Single image generation
program
  .command('generate')
  .description('Generate a single image')
  .option('-t, --title <title>', 'Content title')
  .option('-d, --description <desc>', 'Simple description (alternative to title)')
  .option('-e, --excerpt <excerpt>', 'Content excerpt/summary')
  .option('-c, --category <category>', 'Content category for style matching')
  .option('-o, --output <path>', 'Output file path', './output.webp')
  .option('-s, --style <system>', 'Style system to use', 'illustration')
  .option('-m, --model <model>', 'AI model to use', DEFAULT_MODEL)
  .option('-w, --width <width>', 'Output width', '1200')
  .option('-h, --height <height>', 'Output height', '675')
  .option('-f, --format <format>', 'Output format (webp, jpeg, png)', 'webp')
  .option('-q, --quality <quality>', 'Output quality (1-100)', '85')
  .option('-r, --ref <path>', 'Reference image path (for likeness/style matching)')
  .action(async (options) => {
    const spinner = ora('Initializing...').start();

    try {
      const generator = await createGenerator({
        provider: 'openrouter',
        model: options.model,
        styleSystem: options.style,
        width: parseInt(options.width),
        height: parseInt(options.height),
        format: options.format,
        quality: parseInt(options.quality),
      });

      spinner.text = 'Generating image...';

      let result;
      const refOptions = options.ref ? { referenceImage: options.ref } : {};

      if (options.description) {
        result = await generator.generateFromDescription(
          options.description,
          options.output,
          refOptions
        );
      } else if (options.title) {
        result = await generator.generateFromContent(
          {
            title: options.title,
            excerpt: options.excerpt,
            category: options.category,
          },
          options.output,
          refOptions
        );
      } else {
        spinner.fail('Either --title or --description is required');
        process.exit(1);
      }

      spinner.succeed(
        chalk.green(`Generated: ${options.output} (${result.sizeKB}KB)`)
      );
    } catch (error) {
      spinner.fail(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// Batch generation from directory
program
  .command('batch')
  .description('Generate images for multiple content files')
  .requiredOption('-i, --input <dir>', 'Input directory with content files')
  .requiredOption('-o, --output <dir>', 'Output directory for images')
  .option('-p, --pattern <glob>', 'File pattern to match', '*.mdx')
  .option('-s, --style <system>', 'Style system to use', 'illustration')
  .option('-m, --model <model>', 'AI model to use', DEFAULT_MODEL)
  .option('--progress <file>', 'Progress tracking file')
  .option('--force', 'Force regenerate all images')
  .option('--rate-limit <ms>', 'Rate limit between requests', '2000')
  .action(async (options) => {
    console.log(chalk.cyan('\n🎨 Image Generation - Batch Mode\n'));

    try {
      // Find content files
      const files = fs
        .readdirSync(options.input)
        .filter((f) => {
          if (options.pattern === '*.mdx') return f.endsWith('.mdx');
          if (options.pattern === '*.md') return f.endsWith('.md');
          return f.match(new RegExp(options.pattern.replace('*', '.*')));
        });

      console.log(chalk.dim(`Found ${files.length} content files`));

      // Initialize generator
      const generator = await createGenerator({
        provider: 'openrouter',
        model: options.model,
        styleSystem: options.style,
        progressFile: options.progress,
        rateLimitMs: parseInt(options.rateLimit),
      });

      if (options.force && generator.progressTracker) {
        generator.resetProgress();
      }

      // Ensure output directory
      if (!fs.existsSync(options.output)) {
        fs.mkdirSync(options.output, { recursive: true });
      }

      // Parse content files and generate
      const items = files.map((filename) => {
        const filepath = path.join(options.input, filename);
        const content = fs.readFileSync(filepath, 'utf-8');
        const frontmatter = extractFrontmatter(content);
        const slug = filename.replace(/\.(mdx?|md)$/, '');

        return {
          id: filename,
          filename,
          filepath,
          slug,
          title: frontmatter?.title || slug,
          excerpt: frontmatter?.excerpt || frontmatter?.description,
          category: frontmatter?.category,
        };
      });

      // Filter to remaining items
      const remaining = generator.progressTracker
        ? items.filter((item) => generator.progressTracker.shouldProcess(item.id))
        : items;

      const stats = generator.getProgress() || { completed: 0, failed: 0, skipped: 0 };
      console.log(chalk.dim(`Completed: ${stats.completed}, Remaining: ${remaining.length}\n`));

      if (remaining.length === 0) {
        console.log(chalk.green('All images already generated!'));
        return;
      }

      // Generate
      let count = 0;
      const results = await generator.generateBatch(
        remaining,
        (item) => path.join(options.output, `${item.slug}.webp`),
        {
          onProgress: ({ current, total, item, result }) => {
            count++;
            const shortTitle = item.title.length > 40
              ? item.title.substring(0, 37) + '...'
              : item.title;

            if (result.skipped) {
              console.log(
                chalk.dim(`[${current}/${total}] ⏭️  ${shortTitle} (skipped)`)
              );
            } else {
              console.log(
                chalk.green(`[${current}/${total}] ✅ ${shortTitle} (${result.sizeKB}KB)`)
              );
            }
          },
          onError: ({ item, error }) => {
            console.log(
              chalk.red(`[${count}/${remaining.length}] ❌ ${item.title}`)
            );
            console.log(chalk.dim(`   Error: ${error.message}`));
          },
        }
      );

      // Summary
      console.log(chalk.cyan('\n📊 Summary:'));
      console.log(chalk.green(`   ✅ Success: ${results.success.length}`));
      console.log(chalk.red(`   ❌ Failed: ${results.failed.length}`));
      console.log(chalk.dim(`   ⏭️  Skipped: ${results.skipped.length}`));

      if (results.success.length > 0) {
        const totalSize = results.success.reduce(
          (sum, r) => sum + (r.result.sizeKB || 0),
          0
        );
        console.log(
          chalk.dim(`   📦 Total: ${Math.round(totalSize / 1024)}MB, Avg: ${Math.round(totalSize / results.success.length)}KB`)
        );
      }

      console.log(chalk.green('\n✨ Done!\n'));
    } catch (error) {
      console.error(chalk.red(`\nError: ${error.message}\n`));
      process.exit(1);
    }
  });

// List available styles
program
  .command('styles')
  .description('List available style systems')
  .option('-v, --verbose', 'Show detailed style information')
  .action((options) => {
    console.log(chalk.cyan('\n🎨 Available Style Systems:\n'));

    for (const name of listStyleSystems()) {
      const system = getStyleSystem(name);
      console.log(chalk.bold(`  ${name}`));
      console.log(chalk.dim(`    ${system.description || 'No description'}`));

      if (options.verbose) {
        console.log(chalk.dim(`    Categories: ${Object.keys(system.styles).join(', ')}`));
      }
      console.log('');
    }
  });

// List available models
program
  .command('models')
  .description('List available AI models')
  .action(() => {
    console.log(chalk.cyan('\n🤖 Available Models:\n'));

    for (const [alias, fullName] of Object.entries(AVAILABLE_MODELS)) {
      console.log(`  ${chalk.bold(alias)}`);
      console.log(chalk.dim(`    ${fullName}`));
    }
    console.log('');
  });

// HTML-to-PNG rendering
program
  .command('render')
  .description('Render HTML files to images')
  .argument('[input]', 'HTML file or directory of HTML files')
  .option('-o, --output <path>', 'Output file or directory')
  .option('-p, --pattern <glob>', 'File pattern for directory mode', '*.html')
  .option('-w, --width <width>', 'Override viewport width')
  .option('--height <height>', 'Override viewport height')
  .option('-s, --scale <factor>', 'Device scale factor (pixel density)', '2')
  .option('-f, --format <format>', 'Output format (png, webp, jpeg)', 'png')
  .option('-q, --quality <quality>', 'Output quality for lossy formats (1-100)', '90')
  .option('--wait <ms>', 'Extra wait time after page load (ms)', '0')
  .option('--transparent', 'Transparent background (for DTF transfers)')
  .option('--no-optimize', 'Skip sharp optimization, output raw screenshot')
  .action(async (input, options) => {
    if (!input) {
      console.error(chalk.red('Error: input file or directory is required'));
      process.exit(1);
    }

    const inputPath = path.resolve(input);
    const stat = fs.statSync(inputPath, { throwIfNoEntry: false });

    if (!stat) {
      console.error(chalk.red(`Error: ${input} does not exist`));
      process.exit(1);
    }

    const provider = new HtmlProvider({
      width: options.width ? parseInt(options.width) : undefined,
      height: options.height ? parseInt(options.height) : undefined,
    });

    const renderOpts = {
      width: options.width ? parseInt(options.width) : undefined,
      height: options.height ? parseInt(options.height) : undefined,
      deviceScaleFactor: parseFloat(options.scale),
      waitMs: parseInt(options.wait),
      transparent: options.transparent || false,
    };

    try {
      if (stat.isFile()) {
        // Single file mode
        const spinner = ora('Rendering...').start();
        const outPath = options.output || input.replace(/\.html?$/, `.${options.format}`);
        const buffer = await provider.render(inputPath, renderOpts);

        if (options.optimize !== false) {
          const result = await optimizeAndSave(buffer, outPath, {
            width: null,
            height: null,
            format: options.format,
            quality: parseInt(options.quality),
          });
          spinner.succeed(chalk.green(`Rendered: ${outPath} (${result.sizeKB}KB)`));
        } else {
          fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
          fs.writeFileSync(outPath, buffer);
          spinner.succeed(chalk.green(`Rendered: ${outPath} (${Math.round(buffer.length / 1024)}KB)`));
        }
      } else if (stat.isDirectory()) {
        // Batch directory mode
        const files = fs.readdirSync(inputPath).filter((f) => {
          // Skip a render temp file left behind by an interrupted run — it is a
          // copy of a template, not a template, and batching it renders a
          // duplicate under a garbage name.
          if (f.startsWith(TEMP_RENDER_PREFIX)) return false;
          if (options.pattern === '*.html') return f.endsWith('.html');
          return f.match(new RegExp(options.pattern.replace('*', '.*')));
        });

        if (files.length === 0) {
          console.log(chalk.yellow('No matching HTML files found.'));
          process.exit(0);
        }

        const outDir = options.output || inputPath;
        if (!fs.existsSync(outDir)) {
          fs.mkdirSync(outDir, { recursive: true });
        }

        console.log(chalk.cyan(`\nRendering ${files.length} HTML files...\n`));

        let success = 0;
        let failed = 0;

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const filePath = path.join(inputPath, file);
          const outName = file.replace(/\.html?$/, `.${options.format}`);
          const outPath = path.join(outDir, outName);

          try {
            const buffer = await provider.render(filePath, renderOpts);

            if (options.optimize !== false) {
              const result = await optimizeAndSave(buffer, outPath, {
                width: null,
                height: null,
                format: options.format,
                quality: parseInt(options.quality),
              });
              console.log(chalk.green(`  [${i + 1}/${files.length}] ${outName} (${result.sizeKB}KB)`));
            } else {
              fs.writeFileSync(outPath, buffer);
              console.log(chalk.green(`  [${i + 1}/${files.length}] ${outName} (${Math.round(buffer.length / 1024)}KB)`));
            }
            success++;
          } catch (err) {
            console.log(chalk.red(`  [${i + 1}/${files.length}] ${file} — ${err.message}`));
            failed++;
          }
        }

        console.log(chalk.cyan(`\nDone: ${success} rendered, ${failed} failed\n`));
      }
    } catch (error) {
      console.error(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    } finally {
      await provider.close();
    }
  });

// Template rendering — HTML template + data → image
program
  .command('template')
  .description('Render an HTML template with data to an image')
  .requiredOption('-t, --template <path>', 'Path to HTML template file')
  .requiredOption('-o, --output <path>', 'Output image path')
  .option('-d, --data <path>', 'JSON data file for template interpolation')
  .option('--set <pairs...>', 'Set data values inline (key=value)')
  .option('-s, --scale <factor>', 'Device scale factor', '2')
  .option('-f, --format <format>', 'Output format (png, webp, jpeg)', 'png')
  .option('-q, --quality <quality>', 'Output quality (1-100)', '90')
  .option('--wait <ms>', 'Extra wait for fonts/animations (ms)', '0')
  .option('--transparent', 'Transparent background (for DTF transfers)')
  .action(async (options) => {
    const spinner = ora('Rendering template...').start();

    try {
      // Build data from --data file and/or --set key=value pairs
      let data = {};
      if (options.data) {
        data = loadData(path.resolve(options.data));
      }
      if (options.set) {
        for (const pair of options.set) {
          const eqIdx = pair.indexOf('=');
          if (eqIdx > 0) {
            data[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
          }
        }
      }

      // Render template to HTML string
      const templatePath = path.resolve(options.template);
      const html = renderTemplateFile(templatePath, data);

      // Render HTML to image — pass base URL so relative src paths resolve
      const provider = new HtmlProvider();
      const templateDir = path.dirname(templatePath);
      const renderOpts = {
        deviceScaleFactor: parseFloat(options.scale),
        waitMs: parseInt(options.wait),
        transparent: options.transparent || false,
        baseDir: templateDir,
      };

      const buffer = await provider.renderString(html, renderOpts);
      const result = await optimizeAndSave(buffer, options.output, {
        width: null,
        height: null,
        format: options.format,
        quality: parseInt(options.quality),
      });

      await provider.close();
      spinner.succeed(chalk.green(`Rendered: ${options.output} (${result.sizeKB}KB)`));
    } catch (error) {
      spinner.fail(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

// List available templates
program
  .command('templates')
  .description('List available HTML templates')
  .option('-d, --dir <path>', 'Templates directory', './templates')
  .action((options) => {
    const templates = listTemplates(path.resolve(options.dir));

    if (templates.length === 0) {
      console.log(chalk.yellow(`No templates found in ${options.dir}`));
      return;
    }

    console.log(chalk.cyan(`\nTemplates in ${options.dir}:\n`));
    for (const t of templates) {
      console.log(`  ${chalk.bold(t.name)}`);
      console.log(chalk.dim(`    ${t.path}`));
    }
    console.log('');
  });

// Watch mode — re-render HTML on file change
program
  .command('watch')
  .description('Watch an HTML file and re-render on change')
  .argument('<input>', 'HTML file to watch')
  .option('-o, --output <path>', 'Output image path')
  .option('-s, --scale <factor>', 'Device scale factor', '2')
  .option('-f, --format <format>', 'Output format (png, webp, jpeg)', 'png')
  .option('-q, --quality <quality>', 'Output quality (1-100)', '90')
  .option('--wait <ms>', 'Extra wait for fonts/animations (ms)', '0')
  .option('--transparent', 'Transparent background (for DTF transfers)')
  .action(async (input, options) => {
    const inputPath = path.resolve(input);
    const outPath = options.output || input.replace(/\.html?$/, `.${options.format}`);

    if (!fs.existsSync(inputPath)) {
      console.error(chalk.red(`Error: ${input} does not exist`));
      process.exit(1);
    }

    const provider = new HtmlProvider();
    const renderOpts = {
      deviceScaleFactor: parseFloat(options.scale),
      waitMs: parseInt(options.wait),
      transparent: options.transparent || false,
    };

    async function renderOnce() {
      try {
        const buffer = await provider.render(inputPath, renderOpts);
        const result = await optimizeAndSave(buffer, outPath, {
          width: null,
          height: null,
          format: options.format,
          quality: parseInt(options.quality),
        });
        const time = new Date().toLocaleTimeString();
        console.log(chalk.green(`  [${time}] ${path.basename(outPath)} (${result.sizeKB}KB)`));
      } catch (err) {
        console.log(chalk.red(`  Error: ${err.message}`));
      }
    }

    console.log(chalk.cyan(`\nWatching ${path.basename(input)} → ${path.basename(outPath)}\n`));
    console.log(chalk.dim('  Press Ctrl+C to stop\n'));

    await renderOnce();

    fs.watch(inputPath, { persistent: true }, async (eventType) => {
      if (eventType === 'change') {
        await renderOnce();
      }
    });
  });

// Simple frontmatter extraction
function extractFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = {};
  const lines = match[1].split('\n');

  for (const line of lines) {
    if (line.match(/^\s+-\s/)) continue;
    const keyMatch = line.match(/^(\w+):\s*(.*)$/);
    if (keyMatch) {
      let value = keyMatch[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      frontmatter[keyMatch[1]] = value;
    }
  }

  return frontmatter;
}

// Styled QR code generation
program
  .command('qr')
  .description('Generate a styled QR code with brand presets and optional embedded logo')
  .option('-d, --data <url>', 'URL or text to encode in the QR code')
  .option('-o, --output <path>', 'Output file path')
  .option('-p, --preset <name>', 'Brand preset (signalx, signalx-light, nino, signalx-gradient, nino-gradient)', 'signalx')
  .option('-l, --logo <path>', 'Path to logo image to embed in center')
  .option('-s, --size <pixels>', 'QR code size in pixels', '1000')
  .option('-f, --format <fmt>', 'Output format (png, svg)', 'png')
  .option('--logo-margin <px>', 'Margin around embedded logo', '10')
  .option('--logo-size <fraction>', 'Logo size as fraction of QR (0.1-0.4)', '0.25')
  .option('--margin <px>', 'QR code outer margin', '20')
  .option('--list', 'List available presets')
  .action(async (options) => {
    let generateStyledQR, listPresets;
    try {
      ({ generateStyledQR, listPresets } = await import('./qr-generator.js'));
    } catch (error) {
      console.error(chalk.red('The qr command needs its optional dependencies:'));
      console.error(chalk.dim('  npm install canvas jsdom qr-code-styling'));
      console.error(chalk.dim(`  (${error.message})`));
      process.exit(1);
    }

    if (options.list) {
      console.log(chalk.cyan('\nAvailable QR Presets:\n'));
      for (const p of listPresets()) {
        console.log(`  ${chalk.bold(p.key)} — ${p.name}`);
      }
      console.log('');
      return;
    }

    if (!options.data || !options.output) {
      console.error(chalk.red('Error: --data and --output are required'));
      process.exit(1);
    }

    const spinner = ora('Generating styled QR code...').start();

    try {
      const result = await generateStyledQR({
        data: options.data,
        output: options.output,
        preset: options.preset,
        logo: options.logo,
        size: parseInt(options.size),
        format: options.format,
        logoMargin: parseInt(options.logoMargin),
        logoSize: parseFloat(options.logoSize),
        margin: parseInt(options.margin),
      });

      spinner.succeed(chalk.green(`Generated: ${result.path} (${result.sizeKB}KB)`));
    } catch (error) {
      spinner.fail(chalk.red(`Error: ${error.message}`));
      process.exit(1);
    }
  });

program.parse();

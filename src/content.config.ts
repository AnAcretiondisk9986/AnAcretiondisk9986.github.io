import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const blog = defineCollection({
  loader: glob({
    base: './src/content/blog',
    pattern: [
      '**/*.{md,mdx}',
      '!_templates/**',
      '!**/.obsidian/**',
    ],
  }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    cover: z.string().optional(),
    // 同一天内的发表顺序，1 = 当天第一篇；缺省时按文件名顺序兜底
    dayIndex: z.number().int().min(1).optional(),
    tags: z.array(z.string()).default([]),
    categories: z.array(z.string()).default([]),
    draft: z.boolean().default(false),
    archived: z.boolean().default(false),
    scheduledAt: z.coerce.date().optional(),
    access: z.enum(['public', 'authorized', 'admin']).default('public'),
    // 文章形式：article（常规 Markdown 文章）或 pdf（PDF 交互式文档直接展示）
    format: z.enum(['article', 'pdf']).default('article'),
    pdf: z.string().optional(),
    pdfPages: z.number().int().min(1).optional(),
    pdfSize: z.string().optional(),
    pdfChars: z.number().int().min(0).optional(),
  }),
});

export const collections = { blog };

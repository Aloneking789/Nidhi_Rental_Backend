
import { v2 as cloudinary } from 'cloudinary'
import multer from 'multer'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'

const storage = multer.diskStorage({
  destination: process.env.MULTER_UPLOAD_DIR || tmpdir(),
  filename: (_req, _file, cb) => cb(null, randomUUID()),
})

export const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files are allowed'))
    }
    return cb(null, true)
  },
})

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
})

export const cloudinaryClient = cloudinary

export function assertCloudinaryConfigured() {
  const missing = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']
    .filter((name) => !process.env[name])
  if (missing.length) {
    const error = new Error(`Missing Cloudinary configuration: ${missing.join(', ')}`)
    error.statusCode = 503
    throw error
  }
}
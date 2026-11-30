import { unlink } from 'node:fs/promises'
import { assertCloudinaryConfigured, cloudinaryClient, upload } from '../config/cloudinaryConfig.js'

async function removeTemporaryFiles(files = []) {
  await Promise.all(files.map(async (file) => {
    try {
      await unlink(file.path)
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`Failed to remove uploaded temporary file ${file.path}:`, error)
    }
  }))
}

export function receiveVehicleImages(req, res, next) {
  upload.array('images', 10)(req, res, (error) => {
    if (error) {
      void removeTemporaryFiles(req.files)
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400
      return res.status(status).json({ message: error.message })
    }

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      void removeTemporaryFiles(req.files)
    }
    res.once('finish', cleanup)
    res.once('close', cleanup)
    return next()
  })
}

export async function uploadVehicleImages(files = []) {
  if (!files.length) return []
  assertCloudinaryConfigured()

  const uploaded = []
  try {
    for (const file of files) {
      const image = await cloudinaryClient.uploader.upload(file.path, {
        folder: 'vehicles',
        resource_type: 'image',
      })
      uploaded.push({ url: image.secure_url, publicId: image.public_id })
    }
    return uploaded
  } catch (error) {
    await deleteVehicleImages(uploaded)
    throw error
  }
}

export async function deleteVehicleImages(images = []) {
  await Promise.all(images.map(async ({ publicId }) => {
    try {
      await cloudinaryClient.uploader.destroy(publicId, { resource_type: 'image' })
    } catch (error) {
      console.error(`Failed to remove Cloudinary vehicle image ${publicId}:`, error)
    }
  }))
}

export function normalizeVehicleFormBody(body) {
  const data = { ...body }
  if (data.pickupHubId === '') data.pickupHubId = null

  for (const field of ['seats', 'doors', 'luggage', 'hourlyPrice', 'dailyPrice', 'eventPrice', 'outstationPrice']) {
    if (data[field] === undefined) continue
    if (data[field] === '' && field !== 'seats') {
      data[field] = null
      continue
    }
    const number = Number(data[field])
    if (!Number.isInteger(number)) {
      const error = new Error(`${field} must be a whole number`)
      error.statusCode = 400
      throw error
    }
    data[field] = number
  }

  for (const field of ['ac', 'available', 'popular']) {
    if (data[field] === undefined || typeof data[field] === 'boolean') continue
    if (data[field] !== 'true' && data[field] !== 'false') {
      const error = new Error(`${field} must be true or false`)
      error.statusCode = 400
      throw error
    }
    data[field] = data[field] === 'true'
  }

  for (const field of ['images', 'featureTags']) {
    if (data[field] === undefined || Array.isArray(data[field])) continue
    try {
      const parsed = JSON.parse(data[field])
      data[field] = Array.isArray(parsed) ? parsed : [data[field]]
    } catch {
      data[field] = [data[field]]
    }
  }
  return data
}

export function assertVehiclePayload(body) {
  if (Object.prototype.hasOwnProperty.call(body, 'city')) {
    const error = new Error('city is a PickupHub field, not a Vehicle field. Use pickupHubId to associate a vehicle with an existing hub.')
    error.statusCode = 400
    throw error
  }
}

export async function assertPickupHubExists(prismaClient, body) {
  const { pickupHubId } = body
  if (pickupHubId === undefined || pickupHubId === null) return
  if (typeof pickupHubId !== 'string' || !pickupHubId.trim()) {
    const error = new Error('pickupHubId must be a valid pickup hub ID')
    error.statusCode = 400
    throw error
  }

  const hub = await prismaClient.pickupHub.findUnique({
    where: { id: pickupHubId },
    select: { id: true },
  })
  if (!hub) {
    const error = new Error('pickupHubId must match an existing pickup hub')
    error.statusCode = 400
    throw error
  }
}

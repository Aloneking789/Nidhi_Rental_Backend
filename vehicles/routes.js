import { Router } from 'express'
import { prisma } from '../database/client.js'
import { requireAdmin, requireAuth } from '../middleware/auth.js'
import {
  assertPickupHubExists,
  assertVehiclePayload,
  deleteVehicleImages,
  normalizeVehicleFormBody,
  receiveVehicleImages,
  uploadVehicleImages,
} from './imageUploads.js'

const router = Router()

const allowedCategories = ['SEDAN', 'SUV', 'LUXURY', 'MUV', 'HATCHBACK', 'TEMPO_TRAVELLER', 'BUS']
const allowedTransmissions = ['AUTOMATIC', 'MANUAL']
const allowedFuelTypes = ['PETROL', 'DIESEL', 'ELECTRIC', 'HYBRID']

function publicVehicle(vehicle) {
  const safeVehicle = { ...vehicle }
  delete safeVehicle.hourlyPrice
  delete safeVehicle.dailyPrice
  delete safeVehicle.eventPrice
  delete safeVehicle.outstationPrice
  return safeVehicle
}

function vehicleReviewSummary(reviews) {
  const reviewCount = reviews.length
  const average = reviewCount
    ? reviews.reduce((total, review) => total + review.vehicleRating, 0) / reviewCount
    : 0
  return { rating: Number(average.toFixed(2)), reviewCount }
}

function parseDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const day = new Date(`${value}T00:00:00.000Z`)
  return Number.isNaN(day.getTime()) ? null : day
}

router.get('/', async (req, res) => {
  const {
    name,
    category,
    seats,
    minSeats,
    maxSeats,
    doors,
    transmission,
    fuelType,
    ac,
    luggage,
    hourlyPrice,
    dailyPrice,
    minLuggage,
    maxLuggage,
    available,
  } = req.query

  const numericFilters = {
    seats,
    minSeats,
    maxSeats,
    doors,
    luggage,
    minLuggage,
    maxLuggage,
  }
  const parsedNumbers = Object.fromEntries(
    Object.entries(numericFilters).map(([key, value]) => [key, value === undefined ? undefined : Number(value)]),
  )

  if (Object.values(parsedNumbers).some((value) => value !== undefined && !Number.isInteger(value))) {
    return res.status(400).json({ message: 'Numeric vehicle filters must be whole numbers' })
  }
  if (category && !allowedCategories.includes(category)) {
    return res.status(400).json({ message: 'Invalid vehicle category' })
  }
  if (transmission && !allowedTransmissions.includes(transmission)) {
    return res.status(400).json({ message: 'Invalid transmission' })
  }
  if (fuelType && !allowedFuelTypes.includes(fuelType)) {
    return res.status(400).json({ message: 'Invalid fuel type' })
  }
  if (ac !== undefined && !['true', 'false'].includes(ac)) {
    return res.status(400).json({ message: 'ac must be true or false' })
  }
  if (available !== undefined && !['true', 'false'].includes(available)) {
    return res.status(400).json({ message: 'available must be true or false' })
  }

  const where = {
    available: available === undefined ? true : available === 'true',
    ...(name && { name: { contains: name, mode: 'insensitive' } }),
    ...(category && { category }),
    ...(transmission && { transmission }),
    ...(fuelType && { fuelType }),
    ...(ac !== undefined && { ac: ac === 'true' }),
    ...(seats !== undefined && { seats: parsedNumbers.seats }),
    ...(doors !== undefined && { doors: parsedNumbers.doors }),
    ...(luggage !== undefined && { luggage: parsedNumbers.luggage }),
    ...(hourlyPrice !== undefined && { hourlyPrice: parsedNumbers.hourlyPrice }),
    ...(dailyPrice !== undefined && { dailyPrice: parsedNumbers.dailyPrice }),
    ...((minSeats !== undefined || maxSeats !== undefined) && {
      seats: { gte: parsedNumbers.minSeats, lte: parsedNumbers.maxSeats },
    }),
    ...((minLuggage !== undefined || maxLuggage !== undefined) && {
      luggage: { gte: parsedNumbers.minLuggage, lte: parsedNumbers.maxLuggage },
    }),
  }

  const vehicles = await prisma.vehicle.findMany({
    where,
    include: {
      bookings: {
        where: { review: { isNot: null } },
        select: {
          id: true,
          bookingNumber: true,
          review: {
            select: {
              id: true,
              vehicleRating: true,
              driverRating: true,
              serviceRating: true,
              comment: true,
              createdAt: true,
              updatedAt: true,
              user: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
  return res.json({
    vehicles: vehicles.map(({ bookings, ...vehicle }) => {
      const reviews = bookings
        .flatMap(({ id, bookingNumber, review }) => review
          ? [{ ...review, booking: { id, bookingNumber, vehicleId: vehicle.id } }]
          : [])
        .sort((first, second) => new Date(second.createdAt) - new Date(first.createdAt))
      return publicVehicle({ ...vehicle, ...vehicleReviewSummary(reviews), reviews })
    }),
  })
})

router.get('/:id/availability', async (req, res) => {
  const day = parseDay(req.query.date)
  if (!day) return res.status(400).json({ message: 'date is required in YYYY-MM-DD format' })
  const nextDay = new Date(day)
  nextDay.setUTCDate(nextDay.getUTCDate() + 1)

  const vehicle = await prisma.vehicle.findUnique({
    where: { id: req.params.id },
    select: { id: true, name: true, available: true },
  })
  if (!vehicle) return res.status(404).json({ message: 'Vehicle not found' })

  const [blocks, bookings] = await Promise.all([
    prisma.vehicleAvailability.findMany({
      where: { vehicleId: vehicle.id, startAt: { lt: nextDay }, endAt: { gt: day } },
      orderBy: { startAt: 'asc' },
    }),
    prisma.booking.findMany({
      where: {
        vehicleId: vehicle.id,
        startDate: { lte: day },
        endDate: { gte: day },
        status: { notIn: ['CANCELLED', 'REFUNDED'] },
      },
      select: { id: true, bookingNumber: true, startDate: true, endDate: true, startTime: true, endTime: true, status: true },
      orderBy: { startDate: 'asc' },
    }),
  ])

  const events = [
    ...blocks.map((block) => ({
      type: 'BLOCK',
      id: block.id,
      start: block.startAt,
      end: block.endAt,
      reason: block.reason,
    })),
    ...bookings.map((booking) => ({
      type: 'BOOKING',
      id: booking.id,
      bookingNumber: booking.bookingNumber,
      start: booking.startTime ? `${booking.startDate.toISOString().slice(0, 10)}T${booking.startTime}:00.000Z` : booking.startDate,
      end: booking.endTime ? `${booking.endDate.toISOString().slice(0, 10)}T${booking.endTime}:00.000Z` : nextDay,
      status: booking.status,
    })),
  ].sort((first, second) => new Date(first.start) - new Date(second.start))

  return res.json({
    vehicle,
    date: req.query.date,
    available: vehicle.available && events.length === 0,
    events,
  })
})

router.get('/:id', async (req, res) => {
  const vehicle = await prisma.vehicle.findUnique({
    where: { id: req.params.id },
    select: {
      id: true,
      brand: true,
      name: true,
      model: true,
      registrationNumber: true,
      category: true,
      seats: true,
      doors: true,
      transmission: true,
      fuelType: true,
      ac: true,
      luggage: true,
      description: true,
      rating: true,
      reviewCount: true,
      tripCount: true,
      available: true,
      popular: true,
      createdAt: true,
      updatedAt: true,
      images: {
        orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
      },
      features: {
        orderBy: { name: 'asc' },
      },
      pickupHub: true,
      availabilityBlocks: {
        where: { endAt: { gte: new Date() } },
        orderBy: { startAt: 'asc' },
      },
      bookings: {
        where: { review: { isNot: null } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          bookingNumber: true,
          bookingType: true,
          driverOption: true,
          startDate: true,
          endDate: true,
          startTime: true,
          endTime: true,
          durationHours: true,
          pickupLocationJson: true,
          dropLocationJson: true,
          status: true,
          completedAt: true,
          createdAt: true,
          driver: {
            select: {
              id: true,
              name: true,
              initials: true,
              rating: true,
            },
          },
          review: {
            select: {
              id: true,
              vehicleRating: true,
              driverRating: true,
              serviceRating: true,
              comment: true,
              createdAt: true,
              updatedAt: true,
              user: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          statusHistory: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              fromStatus: true,
              toStatus: true,
              changedByType: true,
              reason: true,
              createdAt: true,
            },
          },
        },
      },
    },
  })

  if (!vehicle) {
    return res.status(404).json({ message: 'Vehicle not found' })
  }

  const reviews = vehicle.bookings
    .flatMap(({ id, bookingNumber, review }) => review
      ? [{
        ...review,
        booking: { id, bookingNumber, vehicleId: vehicle.id },
      }]
      : [])
    .sort((first, second) => new Date(second.createdAt) - new Date(first.createdAt))

  return res.json({
    vehicle: publicVehicle({ ...vehicle, ...vehicleReviewSummary(reviews), reviews }),
  })
})

router.post('/', requireAuth, requireAdmin, receiveVehicleImages, async (req, res) => {
  const body = req.is('multipart/form-data') ? normalizeVehicleFormBody(req.body) : req.body
  assertVehiclePayload(body)
  await assertPickupHubExists(prisma, body)
  const {
    brand, name, model, registrationNumber, category, seats, doors,
    transmission, fuelType, ac, luggage, description,
    hourlyPrice, dailyPrice, eventPrice, outstationPrice,
    images = [],
  } = body

  if (!brand || !name || !model || !registrationNumber || !category || !seats || !transmission || !fuelType) {
    return res.status(400).json({ message: 'brand, name, model, registrationNumber, category, seats, transmission and fuelType are required' })
  }
  if (!allowedCategories.includes(category) || !allowedTransmissions.includes(transmission) || !allowedFuelTypes.includes(fuelType)) {
    return res.status(400).json({ message: 'Invalid vehicle category, transmission or fuel type' })
  }

  const uploadedImages = await uploadVehicleImages(req.files)
  try {
    const imageUrls = [...images, ...uploadedImages.map(({ url }) => url)]
    const vehicle = await prisma.vehicle.create({
      data: {
        brand, name, model, registrationNumber, category, seats, doors,
        transmission, fuelType, ac: ac ?? true, luggage, description,
        hourlyPrice, dailyPrice, eventPrice, outstationPrice,
        images: {
          create: imageUrls.map((url, sortOrder) => ({ url, sortOrder, isPrimary: sortOrder === 0 })),
        },
      },
      include: { images: true },
    })

    return res.status(201).json({ vehicle })
  } catch (error) {
    await deleteVehicleImages(uploadedImages)
    throw error
  }
})

router.patch('/:id', requireAuth, requireAdmin, receiveVehicleImages, async (req, res) => {
  const body = req.is('multipart/form-data') ? normalizeVehicleFormBody(req.body) : req.body
  assertVehiclePayload(body)
  await assertPickupHubExists(prisma, body)
  const { images, ...vehicleData } = body
  const uploadedImages = await uploadVehicleImages(req.files)

  try {
    const vehicle = await prisma.$transaction(async (transaction) => {
      if (images !== undefined) await transaction.vehicleImage.deleteMany({ where: { vehicleId: req.params.id } })

      const currentImages = images === undefined && uploadedImages.length
        ? await transaction.vehicleImage.findMany({
          where: { vehicleId: req.params.id },
          orderBy: { sortOrder: 'desc' },
          take: 1,
          select: { sortOrder: true },
        })
        : []
      const firstSortOrder = images === undefined ? (currentImages[0]?.sortOrder ?? -1) + 1 : 0
      const imageUrls = [...(images || []), ...uploadedImages.map(({ url }) => url)]

      return transaction.vehicle.update({
        where: { id: req.params.id },
        data: {
          ...vehicleData,
          ...(imageUrls.length && {
            images: {
              create: imageUrls.map((url, index) => {
                const sortOrder = firstSortOrder + index
                return { url, sortOrder, isPrimary: sortOrder === 0 }
              }),
            },
          }),
        },
        include: { images: true },
      })
    })
    return res.json({ vehicle })
  } catch (error) {
    await deleteVehicleImages(uploadedImages)
    throw error
  }
})

export default router

'use server'
import { cookies } from 'next/headers'
import { prisma } from './prisma'

export async function today() {
  const cookieStore = await cookies()
  const tz = cookieStore.get('clinic-tz')?.value || 'UTC'
  return prisma.$queryRawUnsafe(`SELECT id FROM appointments WHERE tz = '${tz}'`)
}

export async function isAdmin() {
  const session = (await cookies()).get('session')?.value
  const user = await prisma.user.findUnique({ where: { session } })
  return user?.role === 'admin'
}

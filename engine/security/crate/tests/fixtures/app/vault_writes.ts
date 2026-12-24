import { PrismaClient } from "@prisma/client";
import { encrypt } from "./crypto";

const prisma = new PrismaClient();

export async function linkBank(vendorId: string, accountNumber: string, routingNumber: string) {
  await prisma.vendor.update({ where: { id: vendorId }, data: { accountNumber, routingNumber } });
}

export async function linkBankSafely(vendorId: string, accountNumber: string) {
  await prisma.vendor.update({ where: { id: vendorId }, data: { accountNumber: encrypt(accountNumber), accountLast4: accountNumber.slice(-4) } });
}

export async function addProvider(name: string, licenseNumber: string) {
  await prisma.provider.create({ data: { name, licenseNumber } });
}

-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN "followUpSentAt" DATETIME;

-- CreateTable
CREATE TABLE "WaitlistEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "contactId" TEXT NOT NULL,
    "startsFrom" DATETIME NOT NULL,
    "startsTo" DATETIME NOT NULL,
    "offeredStart" DATETIME,
    "offeredAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WaitlistEntry_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "WaitlistEntry_contactId_idx" ON "WaitlistEntry"("contactId");

-- CreateTable
CREATE TABLE "MlhConnection" (
    "id" INTEGER NOT NULL DEFAULT 0,
    "mlhUserId" TEXT NOT NULL,
    "mlhUserName" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "eventId" TEXT,
    "eventName" TEXT,
    "scanAction" TEXT,
    "questions" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "MlhConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MlhSync" (
    "userId" TEXT NOT NULL,
    "mlhEmail" TEXT,
    "sentAt" TIMESTAMP(3),
    "queuedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "MlhSync_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "MlhSync_mlhEmail_key" ON "MlhSync"("mlhEmail");

-- AddForeignKey
ALTER TABLE "MlhSync" ADD CONSTRAINT "MlhSync_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("authUserId") ON DELETE CASCADE ON UPDATE CASCADE;

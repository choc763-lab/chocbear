// server/server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const multer = require("multer");

const app = express();
app.use(cors());

// ===================== 업로드 폴더 설정 =====================
const uploadDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const unique = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  },
});
const upload = multer({ storage });

app.use("/uploads", express.static(uploadDir));

// ===================== 서버/소켓 설정 =====================
const httpServer = http.createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: ["http://localhost:5173"],
    methods: ["GET", "POST"],
  },
});

// ===================== 경매 상태 =====================

// 팀 당 최대 낙찰 인원 (3 또는 4)
let maxPlayersPerTeam = 3;

// 팀
let teams = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1,
  name: `팀 ${i + 1}`,
  budget: 1000,
  picks: [],
  logo: null,
}));

// 선수
let players = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1,
  name: `선수 ${i + 1}`,
  image: null,
}));

// 미낙찰 선수 리스트 (재경매용)
let unsoldPlayers = [];

// 현재 진행 상태
let currentIndex = 0;       // players 배열에서 현재 인덱스
let currentPlayer = null;   // 현재 경매 중인 선수
let auctionState = "idle";  // "idle" | "active"
let remainingTime = 180;
let highestBid = 0;
let highestBidderId = null;
let timer = null;

// ===================== 공통 함수 =====================

function broadcastState() {
  io.emit("state", {
    teams,
    players,
    currentPlayer,
    auctionState,
    remainingTime,
    maxPlayersPerTeam,
  });
}

function clearAuctionLocalState() {
  currentPlayer = null;
  auctionState = "idle";
  remainingTime = 180;
  highestBid = 0;
  highestBidderId = null;
  clearInterval(timer);
  timer = null;
}

function finalizeCurrentAuction(isAuto = false) {
  // 현재 선수가 없으면 아무 것도 안 함
  if (!currentPlayer) return;

  if (highestBidderId != null) {
    // 최고 입찰자가 있는 경우 → 낙찰 처리
    const winningTeam = teams.find((t) => t.id === highestBidderId);
    if (!winningTeam) {
      // 팀을 못 찾으면 낙찰 없이 미낙찰로 처리
      unsoldPlayers.push(currentPlayer);
    } else {
      // 정원 체크
      if (winningTeam.picks.length >= maxPlayersPerTeam) {
        // 정원 초과 → 미낙찰 처리
        if (!isAuto) {
          // 수동 확정일 경우에만 에러 메시지
          io.to(winningTeam.id).emit(
            "errorMessage",
            `${winningTeam.name}은 이미 정원(${maxPlayersPerTeam})입니다.`
          );
        }
        unsoldPlayers.push(currentPlayer);
      } else if (winningTeam.budget < highestBid) {
        // 예산 부족 → 미낙찰 처리
        if (!isAuto) {
          io.to(winningTeam.id).emit(
            "errorMessage",
            `${winningTeam.name} 예산 부족!`
          );
        }
        unsoldPlayers.push(currentPlayer);
      } else {
        // 정상 낙찰
        winningTeam.budget -= highestBid;
        winningTeam.picks.push({
          id: currentPlayer.id,
          name: currentPlayer.name,
          price: highestBid,
        });
      }
    }
  } else {
    // 최고 입찰자가 없으면 미낙찰 리스트에 추가
    unsoldPlayers.push(currentPlayer);
  }

  io.emit("clearBidLog");

  currentIndex++;
  clearAuctionLocalState();
  broadcastState();
}

function startTimer() {
  clearInterval(timer);
  timer = setInterval(() => {
    remainingTime -= 1;
    io.emit("timer", remainingTime);

    if (remainingTime <= 0) {
      clearInterval(timer);
      timer = null;

      // 시간이 다 되면 자동 낙찰 처리 (isAuto=true)
      finalizeCurrentAuction(true);
    }
  }, 1000);
}

// ===================== 이미지 업로드 =====================

app.post("/upload", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "파일 없음" });
  res.json({ url: `/uploads/${req.file.filename}` });
});

// ===================== 소켓 이벤트 =====================

io.on("connection", (socket) => {
  console.log("🟢 연결됨:", socket.id);
  broadcastState();

  // ---------- 경매 시작 ---------- //
  socket.on("startAuction", () => {
    // 더 이상 경매할 선수가 없으면
    if (currentIndex >= players.length) {
      socket.emit("errorMessage", "더 이상 경매할 선수가 없습니다.");
      return;
    }

    currentPlayer = {
      ...players[currentIndex],
      currentBid: 0,
      highestBidderId: null,
    };

    highestBid = 0;
    highestBidderId = null;
    remainingTime = 180;
    auctionState = "active";

    io.emit("clearBidLog");
    broadcastState();
    startTimer();
  });

  // ---------- 입찰 ---------- //
  socket.on("placeBid", ({ teamId, amount }) => {
    if (auctionState !== "active") return;
    if (!currentPlayer) return;

    const team = teams.find((t) => t.id === teamId);
    if (!team) return;

    // 팀 정원 체크
    if (team.picks.length >= maxPlayersPerTeam) {
      socket.emit(
        "errorMessage",
        `${team.name}은 이미 정원(${maxPlayersPerTeam})입니다.`
      );
      return;
    }

    // 예산 체크 (핵심)
    if (amount > team.budget) {
      socket.emit(
        "errorMessage",
        `예산 부족! 최대 입찰 가능 금액은 ${team.budget}P 입니다.`
      );
      return;
    }

    // 기존 입찰보다 큰 경우에만 반영
    if (amount > highestBid) {
      highestBid = amount;
      highestBidderId = teamId;
      currentPlayer.currentBid = highestBid;
      currentPlayer.highestBidderId = highestBidderId;

      io.emit("bidLog", {
        teamName: team.name,
        amount,
      });

      broadcastState();
    }
  });

  // ---------- 수동 낙찰 확정 후 다음 선수 ---------- //
  socket.on("confirmAndNext", () => {
    if (!currentPlayer) return;
    finalizeCurrentAuction(false);
  });

  // ---------- 다음 선수(스킵) ---------- //
  socket.on("nextPlayer", () => {
    if (currentPlayer) {
      // 현재 선수는 미낙찰 처리
      unsoldPlayers.push(currentPlayer);
    }

    currentIndex++;
    clearAuctionLocalState();
    io.emit("clearBidLog");
    broadcastState();
  });

  // ---------- 전체 리셋 ---------- //
  socket.on("reset", () => {
    teams = teams.map((t, i) => ({
      id: i + 1,
      name: t.name,
      budget: 1000,
      picks: [],
      logo: t.logo,
    }));

    players = players.map((p, i) => ({
      id: i + 1,
      name: p.name,
      image: p.image,
    }));

    unsoldPlayers = [];
    currentIndex = 0;
    clearAuctionLocalState();
    io.emit("clearBidLog");
    broadcastState();
  });

  // ---------- 미낙찰 선수 재경매 ---------- //
  socket.on("restartUnsold", () => {
    if (unsoldPlayers.length === 0) {
      socket.emit("errorMessage", "미낙찰 선수가 없습니다.");
      return;
    }

    // 미낙찰 리스트를 새 players로 재구성
    players = [...unsoldPlayers];
    unsoldPlayers = [];

    currentIndex = 0;
    clearAuctionLocalState();
    io.emit("clearBidLog");
    broadcastState();

    socket.emit(
      "errorMessage",
      "미낙찰 선수 재경매를 위한 목록이 준비되었습니다. 다시 [경매 시작]을 눌러 진행하세요."
    );
  });

  // ===================== Admin 기능 =====================

  socket.on("adminUpdateTeam", (payload) => {
    const t = teams.find((x) => x.id === payload.id);
    if (!t) return;

    if (payload.name !== undefined) t.name = payload.name;
    if (payload.budget !== undefined) t.budget = payload.budget;
    if (payload.logo !== undefined) t.logo = payload.logo;

    broadcastState();
  });

  socket.on("adminUpdatePlayer", (payload) => {
    const p = players.find((x) => x.id === payload.id);
    if (!p) return;

    if (payload.name !== undefined) p.name = payload.name;
    if (payload.image !== undefined) p.image = payload.image;

    if (currentPlayer && currentPlayer.id === p.id) {
      currentPlayer.name = p.name;
      currentPlayer.image = p.image;
    }

    broadcastState();
  });

  socket.on("adminAddTeam", ({ name }) => {
    if (teams.length >= 10) return;

    const newTeam = {
      id: Date.now(),
      name,
      budget: 1000,
      picks: [],
      logo: null,
    };

    teams.push(newTeam);
    broadcastState();
  });

  socket.on("adminDeleteTeam", (teamId) => {
    const t = teams.find((x) => x.id === teamId);
    if (!t) return;
    if (t.picks.length > 0) return;

    teams = teams.filter((x) => x.id !== teamId);
    broadcastState();
  });

  socket.on("adminAddPlayer", ({ name }) => {
    if (players.length >= 40) return;

    const newPlayer = {
      id: Date.now(),
      name,
      image: null,
    };

    players.push(newPlayer);
    broadcastState();
  });

  socket.on("adminDeletePlayer", (playerId) => {
    // 이미 낙찰된 선수는 삭제 불가
    const used = teams.some((t) => t.picks.some((p) => p.id === playerId));
    if (used) return;

    players = players.filter((p) => p.id !== playerId);
    broadcastState();
  });

  socket.on("adminSetConfig", ({ maxPlayersPerTeam: v }) => {
    if (v === 3 || v === 4) {
      maxPlayersPerTeam = v;
      broadcastState();
    }
  });

  socket.on("disconnect", () => {
    console.log("❌ 연결 종료:", socket.id);
  });
});

// ===================== 서버 시작 =====================
const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log("🚀 서버 실행: " + PORT);
});

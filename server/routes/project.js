import { Router } from "express";
import Project from "../model/Project.js";
import Message from "../model/Message.js";
import crypto from "crypto";
import { verifyToken } from "../middleware/verifyToken.js";
import { exec } from "child_process";
import fs from "fs";
import path from "path";

const router = Router();

const getFrontendUrl = (req) => {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const forwardedHost = req.headers["x-forwarded-host"] || req.headers.host;
  const origin = req.headers.origin;

  if (origin) return origin.replace(/\/$/, "");

  if (forwardedProto && forwardedHost) {
    return `${forwardedProto}://${forwardedHost}`.replace(/\/$/, "");
  }

  return (
    process.env.CLIENT_URL ||
    process.env.FRONTEND_URL ||
    "http://localhost:5173"
  ).replace(/\/$/, "");
};

router.post("/create", async (req, res) => {
  try {
    const { name, userId } = req.body;
    const project = await Project.create({ name, userId });
    res.status(200).json(project);
  } catch (error) {
    res.status(500).json(error);
  }
});
// get all project for showing in frontend
router.get("/all/:userId", async (req, res) => {
  try {
    const projects = await Project.find({
      $or: [{ userId: req.params.userId }, { members: req.params.userId }],
    });

    res.json(projects);
  } catch (error) {
    res.status(500).json({ messages: "Server Error" });
  }
});

router.get("/data/:projectId", async (req, res) => {
  try {
    const projectData = await Project.findById(req.params.projectId);
    res.json(projectData);
  } catch (error) {
    res.status(500).json({ messages: "Server Error" });
  }
});

router.get("/messages/:projectId", async (req, res) => {
  try {
    const { projectId } = req.params;
    const messages = await Message.find({ projectId }).sort({ createdAt: 1 });
    res.json(messages);
  } catch (error) {
    return res.status(500).json(error);
  }
});

router.post("/invite-link/:projectId", async (req, res) => {
  try {
    const { projectId } = req.params;

    const { userId } = req.body;

    const project = await Project.findById(projectId);

    if (!project) return res.status(404).json({ message: "Invalid Link" });
    if (project.userId !== userId) {
      res.status(403).json({ message: "Not Allowed (For Owner Only)." });
    }

    const token = crypto.randomBytes(32).toString("hex");

    project.inviteToken = token;
    project.inviteExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await project.save();

    const frontendUrl = getFrontendUrl(req);
    res.json({ inviteLink: `${frontendUrl}/invite/${token}` });
  } catch (error) {
    console.log(error);
    res.status(500).json({ message: "Server Error" });
  }
});

router.get("/invite-project/:token", async (req, res) => {
  try {
    const { token } = req.params;
    const project = await Project.findOne({ inviteToken: token });

    if (!project) return res.status(404).json({ message: "Invalid Link" });

    if (project.inviteExpires < Date.now()) {
      return res.status(400).json({ message: "Link Expired" });
    }

    return res.json({
      projectId: project._id,
      projectName: project.name,
    });
  } catch (error) {
    return res.status(500).json(error);
  }
});

router.post("/invite-join/:token", verifyToken, async (req, res) => {
  try {
    const { token } = req.params;
    const userId = req.userId;

    const project = await Project.findOne({ inviteToken: token });

    if (!project) return res.status(404).json({ message: "Invalid Token" });

    if (project.members.includes(userId))
      return res.status(200).json({ message: "Already Exist." });

    project.members.push(userId);

    await project.save();
    return res.status(200).json({ message: "Joined successfully." });
  } catch (error) {
    console.log(error);
    return res.status(500).json({ message: "Server Error" });
  }
});

router.put("/file/:projectId", async (req, res) => {
  const { projectId } = req.params;
  const { fileName, content } = req.body;

  try {
    const project = await Project.findById(projectId);
    if (!project) return res.status(404).json({ message: "Project not found" });

    const file = project.files.find((f) => f.name === fileName);
    if (file) {
      file.content = content;
    } else {
      project.files.push({ name: fileName, content });
    }

    await project.save();

    res.status(201).json({ message: "File saved successfully." });
  } catch (error) {
    res.status(500).json({ message: "Error saving file." });
  }
});

router.get("/files/:projectId", async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId);

    res.json(project.files);
  } catch (error) {
    res.status(500).json(error);
  }
});

router.post("/run-code", async (req, res) => {
  const { language, code, fileName } = req.body;
  if (!code) {
    return res.status(400).json({ error: "No code provided." });
  }

  // Create a temporary folder inside the server directory
  const tempDir = path.join(process.cwd(), "temp_runs");
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  // Use a subfolder per run to avoid filename collisions and class name mismatch issues (especially in Java/C/C++)
  const runId = crypto.randomBytes(16).toString("hex");
  const runDir = path.join(tempDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  let actualFileName = fileName || "";
  if (language === "java") {
    let className = "Main";
    const publicClassMatch = code.match(/public\s+class\s+(\w+)/);
    if (publicClassMatch) {
      className = publicClassMatch[1];
    } else {
      const classMatch = code.match(/class\s+(\w+)/);
      if (classMatch) {
        className = classMatch[1];
      }
    }
    actualFileName = `${className}.java`;
  } else if (!actualFileName) {
    if (language === "python") actualFileName = "main.py";
    else if (language === "javascript") actualFileName = "main.js";
    else if (language === "c") actualFileName = "main.c";
    else if (language === "cpp") actualFileName = "main.cpp";
    else actualFileName = "main.txt";
  }

  const filePath = path.join(runDir, actualFileName);

  try {
    fs.writeFileSync(filePath, code);

    const isCompiled = ["c", "cpp", "java"].includes(language);

    if (isCompiled) {
      let compileCmd = "";
      let runCmd = "";

      const isWindows = process.platform === "win32";
      const exeExtension = isWindows ? ".exe" : "";
      const runPrefix = isWindows ? "" : "./";

      if (language === "c") {
        compileCmd = `gcc "${actualFileName}" -o "program${exeExtension}"`;
        runCmd = `${runPrefix}program${exeExtension}`;
      } else if (language === "cpp") {
        compileCmd = `g++ "${actualFileName}" -o "program${exeExtension}"`;
        runCmd = `${runPrefix}program${exeExtension}`;
      } else if (language === "java") {
        compileCmd = `javac "${actualFileName}"`;
        const className = actualFileName.replace(/\.java$/, "");
        runCmd = `java -cp . "${className}"`;
      }

      // First compile the program
      exec(compileCmd, { cwd: runDir, timeout: 5000 }, (compileError, compileStdout, compileStderr) => {
        if (compileError) {
          // Compilation failed. Clean up and return compiler errors.
          fs.rm(runDir, { recursive: true, force: true }, () => {});
          return res.json({
            output: `Compilation Error:\n${compileStderr || compileStdout || compileError.message}`,
          });
        }

        // Compilation succeeded. Run the program.
        exec(runCmd, { cwd: runDir, timeout: 5000 }, (runError, runStdout, runStderr) => {
          // Clean up the run directory
          fs.rm(runDir, { recursive: true, force: true }, () => {});

          if (runError && runError.killed) {
            return res.json({ output: "Error: Execution timed out (exceeded 5 seconds limit)." });
          }

          const output = runStdout + runStderr;
          res.json({
            output: output || "✓ Execution completed successfully with no console output.",
          });
        });
      });
    } else {
      // Interpreted languages: Python, JavaScript
      let runCmd = "";
      if (language === "python") {
        runCmd = `python "${actualFileName}"`;
      } else if (language === "javascript") {
        runCmd = `node "${actualFileName}"`;
      }

      exec(runCmd, { cwd: runDir, timeout: 5000 }, (runError, runStdout, runStderr) => {
        // Clean up the run directory
        fs.rm(runDir, { recursive: true, force: true }, () => {});

        if (runError && runError.killed) {
          return res.json({ output: "Error: Execution timed out (exceeded 5 seconds limit)." });
        }

        const output = runStdout + runStderr;
        res.json({
          output: output || "✓ Execution completed successfully with no console output.",
        });
      });
    }
  } catch (err) {
    if (fs.existsSync(runDir)) {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    res.status(500).json({ error: "Server execution error: " + err.message });
  }
});

export default router;

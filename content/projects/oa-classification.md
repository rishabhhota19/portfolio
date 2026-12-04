---
title: AI-Powered Osteoarthritis Classification & Reporting
summary: "Grades knee X-rays with 96% accuracy and gives the doctor a report in under 2 minutes. Tested in a randomized controlled trial at SRM Medical College, Trichy, and in production at Fortis Hospital, Bengaluru."
org: OsteosConnect (on-site project)
period: Jan – Sep 2024
tags: [Computer Vision, Medical Imaging, Segmentation, TensorFlow, SageMaker, EC2 H100, Lambda, React, Android]
featured: true
order: 2
keywords: [osteoarthritis, oa, knee, x-ray, medical imaging, kellgren lawrence, kl grade, segmentation, osteophytes, sclerosis, joint space, randomised controlled trial, randomized controlled trial, rct, srm trichy, srm medical college, fortis, fortis hospital, nagarbhavi, production, founding team, tensorflow, h100, sagemaker, lambda, api gateway, ec2, react, android, fda, patents, radiologist, rbknee, healthcare, classification, report, dicom, emr]
skills: ["TensorFlow", "Computer Vision", "Deep Learning", "CNNs", "Segmentation Models", "X-ray Annotation", "Classification", "Medical Imaging", "AWS (S3, Lambda, SageMaker, EC2)", "Healthcare Automation", "DICOM Processing", "PyDICOM", "Clinical validation against expert readers", "Doctor-validated ground truth", "Protected health data", "Python", "React.js"]
docs: /docs/oa-classification.html
links:
  - label: "See how AI grades a knee X-ray"
    url: "https://canva.link/m2uni490iifmq0s"
  - label: "See how AI writes the report"
    url: "https://canva.link/77fslym60ptp895"
---

## What it does
A knee X-ray goes in, and **in under two minutes** the doctor has a report. The radiologist types one thing: the patient's
mobile number.

## How it works
1. **Capture.** The X-ray is captured in a React or Android app and uploaded, encrypted, to S3.
2. **Grade.** A classification model on SageMaker grades it on the **Kellgren–Lawrence (KL) scale** with **96% accuracy**.
3. **Find and measure.** Segmentation models locate and measure the findings behind each grade: **osteophytes, subchondral
   sclerosis and joint-space narrowing**.
4. **Double-check.** The findings are matched against the grade, so a grade the evidence doesn't support is caught before it
   reaches a doctor.
5. **Report.** A web-based report reaches the doctor, end to end in under two minutes.

DICOM and EMR data stay encrypted, with controlled access. The models are custom, built with patents and FDA approval in mind.

## Clinical trial and production
- **Clinical trial.** Tested in a **randomized controlled trial** at **SRM Medical College, Trichy**, under **Dr. Mahesh
  Magadum**.
- **Against radiologists.** More than 90% concordance with radiologists in the SRM Trichy trials. It surpassed the competitor, RBKnee.
- **Production.** In production at **Fortis Hospital, Nagarbhavi, Bengaluru**, and used across **three clinics**.
- **Feedback loop.** A closed loop retrains the models on doctor-validated labels.

## Stack
React, Android, API Gateway, Lambda, SageMaker, EC2 (H100) and TensorFlow.

## My role
I was an **AI Engineer** on OsteosConnect's founding team, and led the clinicians and engineers who took it from the MVP to
production. Earlier, as an intern, I explored the DICOM X-rays and set up the baseline classifiers (logistic regression,
random forest). Follow-on research with agentic AI is ongoing with OsteosConnect.

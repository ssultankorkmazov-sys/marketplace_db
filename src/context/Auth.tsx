import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react'
import * as auth from '../authService'
interface Ctx{session:auth.AuthSession|null;ready:boolean;login:(e:string,p:string)=>Promise<void>;register:(d:auth.RegisterData)=>Promise<void>;logout:()=>void;updateProfile:(d:{name:string;phone:string;address:string|null})=>Promise<void>}
const C=createContext<Ctx>(null!)
export const AuthProvider=({children}:{children:ReactNode})=>{const[session,setS]=useState<auth.AuthSession|null>(null);const[ready,setReady]=useState(false);const authRevision=useRef(0)
useEffect(()=>{let active=true;const revision=authRevision.current;try{localStorage.removeItem('marketkz_auth');localStorage.removeItem('marketkz_credentials')}catch{/* Auth is server-backed even when browser storage is unavailable. */}void auth.getSession().then(s=>{if(active&&revision===authRevision.current)setS(s)}).catch(()=>{if(active&&revision===authRevision.current)setS(null)}).finally(()=>{if(active&&revision===authRevision.current)setReady(true)});return()=>{active=false}},[])
const login=async(e:string,p:string)=>{const revision=authRevision.current;const next=await auth.login(e,p);if(revision===authRevision.current){authRevision.current++;setS(next);setReady(true)}}
const register=async(d:auth.RegisterData)=>{const revision=authRevision.current;const next=await auth.register(d);if(revision===authRevision.current){authRevision.current++;setS(next);setReady(true)}}
const logout=()=>{++authRevision.current;setS(null);setReady(true);void auth.logout()}
const updateProfile=async(d:{name:string;phone:string;address:string|null})=>{const revision=authRevision.current;const next=await auth.updateProfile(d);if(revision===authRevision.current){authRevision.current++;setS(next);setReady(true)}}
return <C.Provider value={{session,ready,login,register,logout,updateProfile}}>{children}</C.Provider>}
export const useAuth=()=>useContext(C)
